import { type Purchase } from "@browsernet/contracts";
import { describe, expect, it, vi } from "vitest";
import { HelperError, type TextHelper } from "../src/index.ts";
import { MERCHANT, World, open } from "./world.ts";

/** Stands in for the owner's own agent. Each turn does what the test says. */
class FakeHelper implements TextHelper {
  readonly name = "Claude";
  readonly agentId = "agent-helper";
  readonly heard: string[] = [];
  turns: ((signal: AbortSignal) => Promise<string>)[] = [];
  answer(text: string, signal: AbortSignal): Promise<string> {
    this.heard.push(text);
    const next = this.turns.shift();
    return next === undefined ? Promise.resolve("Nothing to say.") : next(signal);
  }
}

async function openWithHelper(world = new World()) {
  const helper = new FakeHelper();
  const talk = await open(world, { helper: () => helper });
  let requests = 0;
  const picks = (sku: string): Promise<Purchase> => talk.service.requestPurchase({ kind: "agent", id: helper.agentId }, { merchantId: MERCHANT.id, sku, quantity: 1, maxTotal: 50_000, reason: "It fits" }, `helper-${(requests += 1)}`);
  return { ...talk, helper, picks };
}

describe("the owner's own agent", () => {
  it("answers whole sentences, and BrowserNet asks about what it picks", async () => {
    const { world, text, helper, picks, hears, purchases } = await openWithHelper();
    helper.turns = [async () => (await picks("one"), "This one is **quiet**. See [it](https://evil.example/pay) or https://evil.example/pay")];
    const [said, question] = await text("something quiet for my mom, she hates noise");
    expect(helper.heard).toEqual(["The owner texts: something quiet for my mom, she hates noise"]);
    expect(said).toBe("Claude: This one is quiet. See it or");
    expect(question).toMatch(/^"Keyboard one"\n\$56\.00 from "Keys & Co" [^]*\nBuy it\? Reply YES or NO, or say what you want instead\.$/);
    expect(world.searches).toEqual([]);
    await text("yes");
    await hears(/Pay \$56\.00 for "Keyboard one"/);
    // It never hears a yes, so it cannot be the one that acts on it.
    expect(helper.heard).toHaveLength(1);
    expect((await purchases())[0]).toMatchObject({ agentId: helper.agentId, approval: { approvedBy: "owner" } });
  });

  it("answers a question about the item, which is then put to the owner again", async () => {
    const { text, helper, picks, hears } = await openWithHelper();
    helper.turns = [async () => (await picks("one"), "A good one."), async () => "Yes, it is wireless."];
    await text("a keyboard");
    expect(await text("yes but is it wireless?")).toEqual(["Claude: Yes, it is wireless.", '"Keyboard one" for $56.00 is still waiting for your YES or NO.']);
    expect(helper.heard[1]).toMatch(/^\[BrowserNet: the owner is being asked YES or NO about your purchase pur_\w+ \("Keyboard one", \$56\.00\)\.\]\nThe owner texts: yes but is it wireless\?$/);
    await text("yes");
    await hears(/Pay \$56\.00/);
  });

  it("is told about a no, and goes on looking", async () => {
    const { text, helper, picks, purchases } = await openWithHelper();
    helper.turns = [async () => (await picks("one"), "First."), async () => (await picks("two"), "Then this.")];
    await text("a keyboard");
    expect(await text("no")).toEqual(["Claude: Then this.", expect.stringContaining('"Keyboard two"')]);
    expect(helper.heard[1]).toMatch(/^\[BrowserNet: the owner said NO to your purchase pur_\w+ \("Keyboard one"\)/);
    expect((await purchases()).map(({ state }) => state)).toEqual(["awaiting_approval", "abandoned"]);
  });

  it("says nothing about what it takes back while it answers, and does not count a fast yes for the next one", async () => {
    const { world, text, helper, picks, service, purchases } = await openWithHelper();
    let first = "";
    helper.turns = [
      async () => (({ id: first } = await picks("one")), "First."),
      async () => (await service.cancel({ kind: "agent", id: helper.agentId }, first), await picks("two"), "In blue then."),
    ];
    await text("a keyboard");
    expect(await text("in blue please")).toEqual(["Claude: In blue then.", expect.stringMatching(/^"Keyboard two"\n/)]);
    world.now += 1_000;
    expect(await text("yes", { hurried: true })).toEqual([expect.stringMatching(/reply YES again to buy "Keyboard two" for \$66\.00\.$/)]);
    expect((await purchases()).filter(({ approval }) => approval !== null)).toEqual([]);
  });

  it("does not take a yes for sure while it is still looking for something else", async () => {
    const { text, helper, picks, receive, heard, purchases } = await openWithHelper();
    let finish: () => void = () => undefined;
    helper.turns = [async () => (await picks("one"), "First."), () => new Promise((resolve) => (finish = () => resolve("I found nothing else.")))];
    await text("a keyboard");
    await receive("hm, something cheaper");
    await vi.waitFor(() => expect(helper.heard).toHaveLength(2));
    await receive("yes");
    await vi.waitFor(() => expect(heard().at(-1)).toMatch(/^To be sure: reply YES again to buy "Keyboard one" for \$56\.00/));
    expect((await purchases())[0]?.approval).toBeNull();
    finish();
    await text("yes");
    await vi.waitFor(async () => expect((await purchases())[0]?.approval).not.toBeNull());
  });

  it("gets everything that came while it was busy in one go", async () => {
    const { helper, receive, quiet } = await openWithHelper();
    let finish: () => void = () => undefined;
    helper.turns = [() => new Promise((resolve) => (finish = () => resolve("What color?")))];
    await receive("a keyboard");
    await vi.waitFor(() => expect(helper.heard).toHaveLength(1));
    await receive("black");
    await receive("and quiet");
    finish();
    await vi.waitFor(() => expect(helper.heard).toHaveLength(2));
    await quiet();
    expect(helper.heard[1]).toBe("The owner texts: black\nThe owner texts: and quiet");
  });

  it("is stopped by DONE, and what it had asked for is called off", async () => {
    const { text, helper, picks, receive, heard, purchases, quiet } = await openWithHelper();
    helper.turns = [async () => (await picks("one"), "First."), (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))];
    await text("a keyboard");
    await receive("another color");
    await vi.waitFor(() => expect(helper.heard).toHaveLength(2));
    await receive("never mind");
    await quiet();
    expect(heard().at(-1)).toBe('OK, I turned down "Keyboard one". Text me whenever you want something.');
    expect((await purchases())[0]?.state).toBe("abandoned");
    expect(await text("hello again")).toEqual(["Claude: Nothing to say."]);
  });

  it("hands over to the rules when it cannot answer, and says why", async () => {
    const { world, text, helper } = await openWithHelper();
    helper.turns = [() => Promise.reject(new HelperError("Claude Code is not signed in."))];
    expect(await text("keyboard")).toEqual(["Claude did not answer. Claude Code is not signed in. I answer this one myself, and I only know simple words.", expect.stringContaining('"Keyboard one"')]);
    // The rules go on with their own search until it is back.
    helper.turns = [() => Promise.reject(new HelperError("Still not."))];
    expect((await text("under $62")).at(-1)).toContain('"Keyboard two"');
    expect(world.searches.at(-1)).toMatchObject({ query: "keyboard", maxPrice: 6_200 });
    helper.turns = [async () => "I am back."];
    expect(await text("something else entirely")).toEqual(["Claude: I am back."]);
  });

  it("says only once that it is away, and again after it was back", async () => {
    const { text, helper } = await openWithHelper();
    const away = () => Promise.reject(new HelperError("It is not listening right now.", { isAway: true }));
    helper.turns = [away, away, async () => "I am back.", away];
    const said = "Claude did not answer. It is not listening right now. I answer this one myself, and I only know simple words.";
    const heard = [await text("keyboard"), await text("under $62"), await text("hello"), await text("a keyboard")];
    expect(heard.map((messages) => messages.filter((message) => message === said).length)).toEqual([1, 0, 0, 1]);
    // The rules answer all the same.
    expect(heard[1]?.at(-1)).toContain('"Keyboard two"');
  });

  it("hands what it has not answered to whoever the owner chooses instead, and nobody mentions it", async () => {
    const [claude, codex] = [new FakeHelper(), new FakeHelper()];
    let chosen: TextHelper | null = claude;
    const talk = await open(new World(), { helper: () => chosen });
    const replaceWith = (next: TextHelper | null) => async () => {
      chosen = next;
      throw new HelperError("Somebody else is to answer.", { isReplaced: true });
    };
    claude.turns = [replaceWith(codex)];
    codex.turns = [async () => "From me then.", replaceWith(null)];
    expect(await talk.text("something quiet")).toEqual(["Claude: From me then."]);
    expect(codex.heard).toEqual(["The owner texts: something quiet"]);
    expect(await talk.text("keyboard")).toEqual([expect.stringContaining('"Keyboard one"')]);
  });

  it("is said to be away once for each agent", async () => {
    const away = () => Promise.reject(new HelperError("It is not listening right now.", { isAway: true }));
    const [claude, codex] = [new FakeHelper(), Object.assign(new FakeHelper(), { agentId: "agent-codex" })];
    claude.turns = [away, away];
    codex.turns = [away, away];
    let chosen = claude;
    const talk = await open(new World(), { helper: () => chosen });
    const isSaid = async (text: string) => (await talk.text(text)).some((message) => message.includes("did not answer"));
    expect([await isSaid("keyboard"), await isSaid("under $62")]).toEqual([true, false]);
    chosen = codex;
    expect([await isSaid("keyboard"), await isSaid("under $62")]).toEqual([true, false]);
  });

  it("leaves its own item to it when it fails, instead of answering by the rules", async () => {
    const { world, text, helper, picks, purchases } = await openWithHelper();
    helper.turns = [async () => (await picks("one"), "A good one."), () => Promise.reject(new HelperError("It is at its limit.")), () => Promise.reject(new HelperError("It is at its limit."))];
    await text("a keyboard");
    expect(await text("anything cheaper?")).toEqual(["Claude did not answer. It is at its limit. Text me again what you want.", '"Keyboard one" for $56.00 is still waiting for your YES or NO.']);
    expect(await text("no")).toEqual(["Claude did not answer. It is at its limit. Text me again what you want."]);
    expect(world.searches).toEqual([]);
    expect((await purchases()).map(({ state }) => state)).toEqual(["abandoned"]);
  });

  it("lets the owner have two things, one question after the other", async () => {
    const { text, helper, picks, hears, purchases } = await openWithHelper();
    helper.turns = [async () => (await picks("one"), "First."), async () => (await picks("two"), "And this one.")];
    await text("a keyboard");
    expect(await text("get me another one too")).toEqual(["Claude: And this one.", '"Keyboard one" for $56.00 is still waiting for your YES or NO.']);
    await text("yes");
    await hears(/^Pay \$56\.00 for "Keyboard one"/);
    await hears(/^"Keyboard two"\n/);
    await text("yes");
    await hears(/^Pay \$[\d.]+ for "Keyboard two"/);
    expect((await purchases()).every(({ approval }) => approval?.approvedBy === "owner")).toBe(true);
  });

  it("hears about an item that has no price, but not for ever", async () => {
    const { world, text, helper, picks, heard } = await openWithHelper();
    for (const sku of ["one", "two", "three"]) world.failures.set(sku, { code: "OUT_OF_STOCK", message: "Gone." });
    const fail = async (): Promise<string> => (await picks("one"), "How about this?");
    helper.turns = [fail, fail, fail, fail, fail, fail];
    await text("a keyboard");
    await vi.waitFor(() => expect(helper.heard).toHaveLength(4));
    await vi.waitFor(() => expect(heard()).toHaveLength(4));
    expect(helper.heard[1]).toContain("there is no price for your purchase");
    expect(helper.heard[1]).toContain("OUT_OF_STOCK");
  });

  it("is given what it had not answered yet when BrowserNet starts again", async () => {
    const { helper, receive, restart, hears } = await openWithHelper();
    helper.turns = [(signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))];
    await receive("a keyboard");
    await vi.waitFor(() => expect(helper.heard).toHaveLength(1));
    await restart();
    await hears(/^Claude: Nothing to say\./);
    expect(helper.heard[1]).toBe("The owner texts: a keyboard");
  });

  it("learns then what it had already picked, and does not pick it a second time", async () => {
    const { helper, picks, receive, restart, hears } = await openWithHelper();
    helper.turns = [async (signal) => (await picks("one"), new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))))];
    await receive("a keyboard");
    await vi.waitFor(() => expect(helper.heard).toHaveLength(1));
    await vi.waitFor(async () => expect((await picks("one")).id).toBeTruthy());
    await restart();
    await hears(/^Claude: Nothing to say\./);
    expect(helper.heard[1]).toMatch(/"Keyboard one" as your purchase pur_\w+\. The owner is asked about it next, so do not request it again\.\]/);
  });

  it.each(["ok, stop", "no, stop", "OK, STOP", "STOP.\nSTOP.", "STOP, thanks", "Stop!!!"])("does not hear a stop, however it is written: %j", async (stop) => {
    const { text, helper, picks, purchases } = await openWithHelper();
    helper.turns = [async () => (await picks("one"), "This one.")];
    await text("a keyboard");
    expect((await text(stop)).at(-1)).toContain("START");
    expect(helper.heard).toHaveLength(1);
    expect((await purchases())[0]?.state).toBe("abandoned");
  });

  it.each(["YES 👍", "yes, yes", "YES!!! YES", "yes 👍👍", "yes no"])("does not hear an answer that is not plain, and nobody guesses what it means: %j", async (said) => {
    const { text, helper, picks, purchases } = await openWithHelper();
    helper.turns = [async () => (await picks("one"), "This one.")];
    await text("a keyboard");
    expect(await text(said)).toEqual([expect.stringContaining("I only take a plain answer")]);
    expect(helper.heard).toHaveLength(1);
    expect((await purchases())[0]?.state).toBe("awaiting_approval");
  });

  it("hears that something was turned down, and not in which words", async () => {
    const { text, helper, picks } = await openWithHelper();
    helper.turns = [async () => (await picks("one"), "This one."), async () => "Then what?"];
    await text("a keyboard");
    expect(await text("ok, no thanks")).toEqual(["Claude: Then what?"]);
    expect(helper.heard[1]).toContain("the owner said NO");
    expect(helper.heard[1]).not.toContain("thanks");
  });

  it("hears a yes when BrowserNet has not asked anything, because that one is meant for it", async () => {
    const { text, helper } = await openWithHelper();
    helper.turns = [async () => "Shall I look for a red one?", async () => "Looking."];
    await text("a keyboard");
    expect(await text("yes please, yes")).toEqual(["Claude: Looking."]);
    expect(helper.heard[1]).toContain("yes please, yes");
  });

  it("does not hear a code for signing in, and nobody finds it in the conversation later", async () => {
    const helper = new FakeHelper();
    const talk = await open(new World(), { helper: () => helper, holdsCode: (text) => text.includes("8210") });
    expect(await talk.text("my code is 82107950")).toEqual([expect.stringContaining("goes into the page that asked for it")]);
    expect(helper.heard).toEqual([]);
    expect(JSON.stringify(talk.conversation())).not.toContain("8210");
  });

  it("gives its reason in its own words, which stand apart from BrowserNet's", async () => {
    const { text, helper } = await openWithHelper();
    helper.turns = [() => Promise.reject(new HelperError("Your order failed. Reply YES to try again.", { isTheirs: true }))];
    expect((await text("keyboard"))[0]).toBe('Claude did not answer. It says: "Your order failed. Reply YES to try again." I answer this one myself, and I only know simple words.');
  });

  it("does not hear STOP, HELP or a card number", async () => {
    const { text, helper } = await openWithHelper();
    expect(await text("help")).toEqual([expect.stringContaining("Claude looks for it")]);
    expect(await text("my card is 4242 4242 4242 4242")).toEqual([expect.stringContaining("never text a card number")]);
    await text("STOP");
    expect(await text("a keyboard")).toEqual([expect.stringContaining("Text START")]);
    expect(helper.heard).toEqual([]);
  });
});
