import { describe, expect, it, vi } from "vitest";
import { HelperError } from "../src/index.ts";
import { away, openWithHelper, slowTurn } from "./fake-helper.ts";
import { FakeAccount, product, World } from "./world.ts";

type Talk = Awaited<ReturnType<typeof openWithHelper>>;
const states = async ({ purchases }: Talk) => Object.fromEntries((await purchases()).map(({ request, agentId, state }) => [`${request.sku} of ${agentId}`, state]));
const approved = async ({ purchases }: Talk) => (await purchases()).filter(({ approval }) => approval !== null);
const isHeard = ({ helper }: Talk, count: number) => vi.waitFor(() => expect(helper.heard).toHaveLength(count));

/** What the owner and their agent say can cross, and an agent that has to be woken can take minutes. */
describe("a yes", () => {
  it("is not turned into a no by what the owner had asked the agent before it", async () => {
    const talk = await openWithHelper();
    const { world, helper, picks, text, receive, hears, quiet, heard } = talk;
    const wake = slowTurn();
    helper.turns = [async () => (await picks("one"), "This one."), wake.turn];
    await text("a keyboard");
    await receive("do you have more?");
    await isHeard(talk, 2);
    world.now += 60_000;
    await receive("yes");
    await hears(/reply YES again to buy "Keyboard one"/);
    wake.fails();
    await quiet();
    expect(heard().join(" ")).not.toContain("turned it down");
    expect(await states(talk)).toEqual({ "one of agent-helper": "awaiting_approval" });
  });

  it("does not buy the agent's item right after that took the place of BrowserNet's own", async () => {
    const talk = await openWithHelper();
    const { world, helper, picks, text, receive, hears, quiet } = talk;
    let priced = (): void => undefined;
    helper.turns = [
      away,
      async () => {
        world.gate = new Promise((resolve) => (priced = resolve));
        await picks("two");
        return "One moment.";
      },
    ];
    await text("keyboard");
    await receive("show me what else is there");
    await hears(/^Claude: One moment\.$/);
    world.now += 70_000;
    priced();
    await hears(/^"Keyboard two"\n/);
    world.now += 1_500;
    await receive("yes");
    await quiet();
    expect(await approved(talk)).toEqual([]);
  });

  it("does not count when it is the second of two that were both meant for the item before", async () => {
    const talk = await openWithHelper();
    const { world, helper, picks, text, shopper, quiet, heard, conversation } = talk;
    helper.turns = [async () => (await picks("one"), "This one."), async () => (await picks("two"), "Then this one.")];
    await text("a keyboard");
    await text("no");
    const crossed = heard().length;
    const shownFor = (ms: number, upTo = Number.POSITIVE_INFINITY) => {
      const had = conversation().messages.slice(0, upTo);
      return (id: string) => (had.some((message) => message.id === id) ? ms : null);
    };
    // The new question is not on the phone yet.
    await shopper().take({ id: "yes-1", text: "yes", shownFor: shownFor(9_000, conversation().messages.length - 1) });
    await quiet();
    expect(heard().slice(crossed)).toEqual([expect.stringMatching(/^Our texts crossed\. "Keyboard two"/)]);
    world.now += 1_000;
    await shopper().take({ id: "yes-2", text: "yes", shownFor: shownFor(1_000) });
    await quiet();
    expect(heard().at(-1)).toContain('reply YES again to buy "Keyboard two"');
    expect(await approved(talk)).toEqual([]);
    world.now += 2_000;
    await shopper().take({ id: "yes-3", text: "yes", shownFor: shownFor(2_000) });
    await quiet();
    expect((await approved(talk)).map(({ request }) => request.sku)).toEqual(["two"]);
  });
});

describe("a no", () => {
  it.each(["any alternatives?", "another one", "do you have more?"])("to the agent's item is not what %j means", async (said) => {
    const talk = await openWithHelper();
    talk.helper.turns = [async () => (await talk.picks("one"), "This one."), away];
    await talk.text("a keyboard");
    await talk.text(said);
    expect(await states(talk)).toEqual({ "one of agent-helper": "awaiting_approval" });
  });

  it.each(["npo", "is it loud?"])("ends what %j was about, so that nobody searches for that later", async (said) => {
    const talk = await openWithHelper();
    const { world, helper, picks, text, receive, quiet } = talk;
    const wake = slowTurn();
    helper.turns = [async () => (await picks("one"), "This one."), wake.turn, away];
    await text("a keyboard");
    await receive(said);
    await isHeard(talk, 2);
    world.now += 10_000;
    await receive("no");
    await vi.waitFor(async () => expect(await states(talk)).toEqual({ "one of agent-helper": "abandoned" }));
    wake.fails();
    await quiet();
    expect(world.searches).toEqual([]);
  });

  it("reaches the agent however many came before it", async () => {
    const world = new World();
    world.products = ["one", "two", "three", "four", "five", "six"].map((id) => product(id, 5_000));
    const { helper, picks, text } = await openWithHelper(world);
    helper.turns = world.products.map(({ id }) => async () => (await picks(id), "This one?"));
    await text("a keyboard");
    for (const { id } of world.products.slice(1)) expect((await text("no")).at(-1)).toContain(`"Keyboard ${id}"`);
  });

  it("is confirmed when the agent is disconnected before it has answered", async () => {
    const { helper, picks, text, disconnect } = await openWithHelper();
    helper.turns = [async () => (await picks("one"), "This one."), () => (disconnect(), Promise.reject(new HelperError("", { isReplaced: true })))];
    await text("a keyboard");
    expect(await text("no")).toEqual(["OK, I turned it down. Text me what you want instead."]);
  });

  it("to BrowserNet's own item still brings the next one when the agent answers something else meanwhile", async () => {
    const talk = await openWithHelper();
    const { world, helper, text, receive, hears, quiet, heard, purchases } = talk;
    const wake = slowTurn();
    helper.turns = [away, wake.turn];
    await text("keyboard");
    await receive("is it loud?");
    await isHeard(talk, 2);
    let priced = (): void => undefined;
    world.gate = new Promise((resolve) => (priced = resolve));
    world.now += 10_000;
    await receive("no");
    await vi.waitFor(async () => expect(await purchases()).toHaveLength(2));
    wake.answers("It is quiet.");
    await hears(/^Claude: It is quiet\.$/);
    priced();
    await quiet();
    expect(heard().at(-1)).toMatch(/^"Keyboard two"\n/);
  });

  it("is confirmed while another item waits for the account, so that nobody says it twice and drops that one", async () => {
    const world = new World();
    world.account = new FakeAccount(() => world.now);
    await world.account.approve();
    world.failures.set("one", { code: "ACCOUNT_NOT_READY", message: "Your Shop account has no delivery address." });
    const { helper, picks, text } = await openWithHelper(world);
    helper.turns = [async () => (await picks("one"), "This one."), async () => (await picks("two"), "And this one."), away];
    await text("a keyboard");
    await text("and a second one as well");
    expect((await text("no")).join(" ")).toContain("OK, I turned it down.");
  });
});

describe("an item", () => {
  it("that the agent had requested before a restart still takes the place of BrowserNet's own", async () => {
    const talk = await openWithHelper();
    const { helper, picks, text, receive, restart, quiet, heard } = talk;
    const untilClosed = (signal: AbortSignal) => new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    helper.turns = [away, async (signal) => (await picks("two"), untilClosed(signal)), async () => "Then this quieter one."];
    await text("keyboard");
    await receive("something quieter");
    await vi.waitFor(async () => expect(await states(talk)).toMatchObject({ "two of agent-helper": "awaiting_approval" }));
    await restart();
    await quiet();
    expect(heard().at(-1)).toMatch(/^"Keyboard two"\n/);
    expect(await states(talk)).toEqual({ "one of agent-texts": "abandoned", "two of agent-helper": "awaiting_approval" });
  });

  it("that waited for the account and was promised comes, whatever the agent answers meanwhile", async () => {
    const world = new World();
    const account = new FakeAccount(() => world.now);
    world.account = account;
    const { helper, text, receive, hears, quiet, heard } = await openWithHelper(world);
    helper.turns = [away, async () => "About three days."];
    await text("keyboard under $90");
    let priced = (): void => undefined;
    world.gate = new Promise((resolve) => (priced = resolve));
    await account.approve();
    await hears(/I am getting the full price now/);
    await receive("how long does delivery take?");
    await hears(/^Claude: About three days\.$/);
    priced();
    await quiet();
    expect(heard().at(-1)).toMatch(/^"Keyboard one"\n/);
  });

  it("does not leave the owner waiting when BrowserNet asks about its own while the agent's still gets a price", async () => {
    const world = new World();
    const { helper, picks, receive, quiet, heard, purchases } = await openWithHelper(world);
    let priced = (): void => undefined;
    helper.turns = [
      async () => {
        world.gate = new Promise((resolve) => (priced = resolve));
        await picks("two");
        return "One moment.";
      },
      away,
    ];
    await receive("a keyboard");
    await vi.waitFor(() => expect(heard().at(-1)).toBe("Claude: One moment."));
    world.gate = Promise.resolve();
    await receive("keyboard under $90");
    await vi.waitFor(() => expect(heard().at(-1)).toMatch(/^"Keyboard one"\n/));
    await quiet();
    expect(await purchases()).toHaveLength(2);
    priced();
  });
});

describe("a question about an item that is not on offer any more", () => {
  it.each(["is it loud?", "when will it arrive?", "npo"])("is not taken for a search when the agent is away: %j", async (said) => {
    const { world, helper, picks, text } = await openWithHelper();
    helper.turns = [async () => (await picks("one"), "This one."), away];
    await text("a keyboard");
    await text("yes");
    const [why, answer] = await text(said);
    expect(why).toBe("Claude did not answer. It cannot be reached right now. Until it is back I answer myself, and I only know simple words.");
    expect(answer).toBe(said === "npo" ? "There is nothing to answer right now. Text me what you want, or HELP." : "Only Claude can answer questions about an item, and it is not there right now. Ask again later, or text me what to look for, such as: wireless keyboard under $70.");
    expect(world.searches).toEqual([]);
  });
});
