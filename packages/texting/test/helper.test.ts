import { describe, expect, it, vi } from "vitest";
import { HelperError, type TextHelper } from "../src/index.ts";
import { FakeHelper, openWithHelper } from "./fake-helper.ts";
import { MERCHANT, World, open } from "./world.ts";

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
    // What the owner was asked about meanwhile is still theirs to answer.
    expect(await text("something else entirely")).toEqual(["Claude: I am back.", '"Keyboard two" for $66.00 is still waiting for your YES or NO.']);
  });

  it("leaves the question about what the rules have found to BrowserNet, until it has found something itself", async () => {
    const { text, helper, picks, hears, purchases } = await openWithHelper();
    const busy = () => Promise.reject(new HelperError("It is at its limit.", { isAway: true }));
    helper.turns = [busy, async () => "It has quiet keys."];
    await text("keyboard");
    expect(await text("why this one?")).toEqual(["Claude: It has quiet keys.", '"Keyboard one" for $56.00 is still waiting for your YES or NO.']);
    expect(helper.heard[1]).toMatch(/^\[BrowserNet: the owner is being asked YES or NO about something that BrowserNet itself found while you could not be reached \("Keyboard one", \$56\.00\)\./);
    await text("yes");
    await hears(/Pay \$56\.00 for "Keyboard one"/);
    expect([helper.heard.length, (await purchases()).map(({ state }) => state)]).toEqual([2, ["handed_off"]]);

    helper.turns = [busy, async () => (await picks("two"), "Then this one.")];
    await text("a keyboard");
    expect(await text("something quieter")).toEqual(["Claude: Then this one.", expect.stringContaining('"Keyboard two"\n$66.00')]);
    expect((await purchases()).map(({ state }) => state).toSorted()).toEqual(["abandoned", "awaiting_approval", "handed_off"]);
  });

  it("hears of a search that the rules have begun, which only ends when it finds something itself", async () => {
    const { world, receive, quiet, heard, helper, picks, purchases } = await openWithHelper();
    let priced = (): void => undefined;
    world.gate = new Promise((resolve) => (priced = resolve));
    helper.turns = [() => Promise.reject(new HelperError("It is at its limit.", { isAway: true })), async () => "On it.", async () => (await picks("two"), "Then this one.")];
    await receive("keyboard under $90");
    await vi.waitFor(async () => expect(await purchases()).toHaveLength(1));
    await receive("in black please");
    await vi.waitFor(() => expect(helper.heard).toHaveLength(2));
    expect(helper.heard[1]).toMatch(/^\[BrowserNet: because you could not be reached, BrowserNet itself is looking for "keyboard" up to \$90\.00, and asks the owner about what it finds\. It stops that as soon as you request something for them\.\]/);
    await vi.waitFor(() => expect(heard().at(-1)).toBe("Claude: On it."));
    priced();
    await quiet();
    expect(heard().at(-1)).toMatch(/^"Keyboard one"\n/);
    await receive("something quieter");
    await vi.waitFor(() => expect(heard().at(-1)).toMatch(/^"Keyboard two"\n/));
    expect((await purchases()).map(({ state }) => state)).toEqual(["awaiting_approval", "abandoned"]);
  });

  it("is said to be woken once its app has agreed, and a no is confirmed before the owner has to wait", async () => {
    const { text, helper, picks, receive, hears, heard } = await openWithHelper();
    let come = (): void => undefined;
    helper.turns = [async () => (await picks("one"), "This one."), (_, onWoken) => (onWoken(), new Promise((resolve) => (come = () => resolve("Then what about blue?"))))];
    await text("a keyboard");
    await receive("no");
    await hears(/^OK, I turned it down\. I am waking Claude for this, which can take a minute or two\.$/);
    come();
    await hears(/^Claude: Then what about blue\?$/);
    expect(heard().filter((message) => message.includes("turned it down"))).toHaveLength(1);
  });

  it("is said not to have come after every time that it was woken, even if the owner knew that before", async () => {
    const { text, helper } = await openWithHelper();
    const asleep = (_: AbortSignal, onWoken: () => void) => (onWoken(), new Promise<string>((_resolve, reject) => setTimeout(reject, 20, new HelperError("It was woken, but has not come for your text.", { isAway: true }))));
    const resting = () => Promise.reject(new HelperError("It was woken, but has not come for your text.", { isAway: true }));
    helper.turns = [asleep, resting, asleep];
    const said = "Claude did not answer. It was woken, but has not come for your text. Until it is back I answer myself, and I only know simple words.";
    const heard = [await text("keyboard"), await text("under $62"), await text("under $61")];
    expect(heard.map((messages) => messages.includes(said))).toEqual([true, false, true]);
  });

  it("is not blamed on the owner's choice, and leaves a plain no plain, while it is away", async () => {
    const { text, helper } = await openWithHelper();
    const away = () => Promise.reject(new HelperError("It cannot be reached right now.", { isAway: true }));
    helper.turns = [away, away, away];
    await text("keyboard");
    expect(await text("is it loud?")).toEqual([expect.stringMatching(/^Only Claude can answer questions about an item, and it is not there right now\. Ask again later, or reply YES to buy it/), '"Keyboard one" for $56.00 is still waiting for your YES or NO.']);
    // A slip of the finger goes to the agent, and is about the same item when it comes back unanswered.
    expect(await text("npo")).toEqual([expect.stringContaining('"Keyboard two"')]);
  });

  it("says only once that it is away, and again after it was back", async () => {
    const { text, helper } = await openWithHelper();
    const away = () => Promise.reject(new HelperError("It is not listening right now.", { isAway: true }));
    helper.turns = [away, away, async () => "I am back.", away];
    const said = "Claude did not answer. It is not listening right now. Until it is back I answer myself, and I only know simple words.";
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
    expect(await text("no")).toEqual(["OK, I turned it down. Claude did not answer. It is at its limit. Text me again what you want."]);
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
