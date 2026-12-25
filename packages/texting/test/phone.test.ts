import { Secret, type TextConversation } from "@browsernet/contracts";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createPhotonService, hintAt, newLineState, openPhoneLine, type PhoneItem, type PhoneLine, readOwner, type TextHelper } from "../src/index.ts";
import { LINE_NUMBER, OWNER_NUMBER, PHOTON_KEY, PROJECT, startFakePhoton } from "./fake-photon.ts";
import { open as openTexts, World } from "./world.ts";

interface Setup {
  world?: World;
  helper?: () => TextHelper | null;
  /** The saved state of the connection. */
  memory?: { value: unknown };
  photon?: Awaited<ReturnType<typeof startFakePhoton>>;
  retryMs?: number;
}

async function open({ world = new World(), helper, memory = { value: null }, photon: given, retryMs = 5 }: Setup = {}) {
  const photon = given ?? (await startFakePhoton());
  let line: PhoneLine | null = null;
  const talk = await openTexts(world, { phone: () => line?.status() ?? null, ...(helper && { helper }) });
  const reports: unknown[] = [];
  const connect = async (conversation = "live"): Promise<void> => {
    line = await openPhoneLine({
      texts: talk.shopper(),
      service: createPhotonService({ projectId: PROJECT, apiKey: new Secret(PHOTON_KEY), baseUrl: photon.url, gapMs: 0 }),
      owner: OWNER_NUMBER,
      number: LINE_NUMBER,
      conversation,
      store: { load: async () => structuredClone(memory.value), save: async (value) => void (memory.value = JSON.parse(JSON.stringify(value))) },
      retryMs,
      report: (context, error) => reports.push(context, error),
    });
  };
  const status = () => talk.conversation().phone;
  const until = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 10_000, interval: 5 });
  await connect();
  onTestFinished(async () => {
    await line?.close();
    if (given === undefined) await photon.close();
    expect(reports).toEqual([]);
  });
  const isUp = () => until(() => expect(status()?.state).toMatch(/^(waiting|connected)$/));
  /** Texts from the phone, and gives what comes back to it. */
  async function text(message: string, changes: Parameters<typeof photon.receive>[1] = {}): Promise<string[]> {
    const before = photon.texts.length;
    world.now += 10_000;
    photon.receive(message, changes);
    await until(() => {
      expect(photon.texts.length).toBeGreaterThan(before);
      expect(talk.conversation().working).toBe(false);
      expect(photon.texts.at(-1)).toBe(talk.heard().at(-1));
    });
    return photon.texts.slice(before);
  }
  const phoneHears = (pattern: RegExp) => until(() => expect(photon.texts.filter((line) => pattern.test(line))).toHaveLength(1));
  return { ...talk, world, photon, memory, status, until, isUp, text, phoneHears, connect, reports, hangUp: async () => line?.close() };
}

describe("the owner's phone", () => {
  it("carries the whole purchase: search, question, YES, payment link", async () => {
    const { text, isUp, status, photon, phoneHears, purchases } = await open();
    await isUp();
    expect(status()).toEqual({ state: "waiting", owner: "+1 ... 0100", number: LINE_NUMBER, problem: null });
    expect(await text("hi")).toEqual([expect.stringContaining("What should I look for?")]);
    expect(status()?.state).toBe("connected");
    expect((await text("wireless keyboard under $70")).at(-1)).toMatch(/^"Keyboard one"\n[^]*Reply YES, NO or CHEAPER/);
    await text("**YES**", { content: { type: "text", format: "markdown", text: "**YES**" } });
    await phoneHears(/^Pay \$56\.00 for "Keyboard one" here:\nhttps:/);
    expect((await purchases())[0]).toMatchObject({ approval: { approvedBy: "owner" } });
    const texts = photon.requests.filter(({ content }) => content.type === "text");
    expect(texts.every(({ spaceId, senderId }) => spaceId === "pho_spc_1" && senderId === "pho_usr_agent")).toBe(true);
    expect(new Set(texts.map(({ key }) => key)).size).toBe(texts.length);
  });

  it("hangs up at once, however long it would wait before it tries again", async () => {
    // Longer than this test may take.
    const { isUp, hangUp } = await open({ retryMs: 3_600_000 });
    await isUp();
    await hangUp();
  });

  it("answers nobody but the owner, and says that somebody tried", async () => {
    const { photon, isUp, status, until, conversation, text } = await open();
    await isUp();
    photon.receive("YES", { from: "+14155550177" });
    photon.receive("YES", { from: "someone@example.com" });
    await until(() => expect(status()?.problem).toContain("s***@example.com"));
    photon.receive("YES", { kind: "group" });
    // The owner's own text comes after all of them, so they have been dealt with.
    expect(await text("hi")).toHaveLength(1);
    expect(conversation().messages.map(({ text: said }) => said)).toEqual(["hi", expect.anything()]);
    expect(status()).toMatchObject({ state: "connected", problem: null });
  });

  it.each(["sms", "rcs"])("does not act on a text that came as %s, because its sender can be made up", async (transport) => {
    const { photon, isUp, status, until, conversation, text } = await open();
    await isUp();
    photon.receive("YES", { transport });
    await until(() => expect(status()).toMatchObject({ state: "waiting", problem: expect.stringMatching(/came as an SMS and not over iMessage, so I did not act on it/) }));
    expect(await text("hi")).toHaveLength(1);
    expect(conversation().messages.map(({ text: said }) => said)).toEqual(["hi", expect.anything()]);
    expect(status()).toMatchObject({ state: "connected", problem: null });
    await text("help", { transport: null });
    expect(conversation().messages).toHaveLength(4);
  });

  it("goes on where it was after the connection was cut, and deals with each text once", async () => {
    const { photon, isUp, text, until, conversation } = await open();
    await isUp();
    await text("hi");
    photon.cutOff();
    await text("help");
    await until(() => expect(photon.subscriptions.length).toBeGreaterThan(1));
    // Never from 0 again, which would skip what came in between.
    expect(photon.subscriptions.slice(1).every((cursor) => cursor > 0)).toBe(true);
    photon.receive("hi", { id: "pho_msg_in_1" });
    await text("thanks");
    expect(conversation().messages.filter(({ from }) => from === "owner").map(({ text: said }) => said)).toEqual(["hi", "help", "thanks"]);
  });

  it("sends a text once when the answer to it was lost", async () => {
    const { photon, isUp, text, until } = await open();
    await isUp();
    photon.failures.push("lost", { status: 503, code: "UPSTREAM_UNAVAILABLE" });
    expect(await text("hi")).toHaveLength(1);
    await until(() => expect(photon.requests).toHaveLength(3));
    expect(photon.texts).toHaveLength(1);
    expect(new Set(photon.requests.map(({ key }) => key)).size).toBe(1);
  });

  it("sends after a restart what it could not send before, and nothing from before the phone was there", async () => {
    const first = await open();
    await first.isUp();
    // This one is only in the console.
    first.world.now += 10_000;
    await first.receive("thanks");
    await first.quiet();
    await first.text("hi");
    expect(first.photon.texts).toHaveLength(1);
    await first.hangUp();
    await first.receive("help");
    await first.quiet();
    first.photon.receive("thanks");
    await first.connect();
    await first.until(() => expect(first.photon.texts).toHaveLength(3));
    expect(first.photon.texts.slice(1)).toEqual([expect.stringContaining("Text me what you want, such as"), expect.stringContaining("Any time.")]);
  });

  it("takes the YES to a question from before a restart", async () => {
    const { isUp, text, hangUp, connect, restart, phoneHears } = await open();
    await isUp();
    await text("keyboard");
    await hangUp();
    await restart();
    await connect();
    await isUp();
    await text("yes");
    await phoneHears(/^Pay \$56/);
  });

  it("can be closed while a search is going on, and answers that text the next time", async () => {
    const { world, photon, isUp, until, hangUp, connect, restart, conversation, phoneHears } = await open();
    await isUp();
    world.isStuck = true;
    photon.receive("keyboard");
    await until(() => expect(world.searches).toHaveLength(1));
    await hangUp();
    world.isStuck = false;
    await restart();
    await connect();
    await phoneHears(/^"Keyboard one"\n/);
    expect(conversation().messages.filter(({ from }) => from === "owner")).toHaveLength(1);
  });

  it("keeps the practice shop's conversation apart from the one about real stores", async () => {
    const memory = { value: null };
    const live = await open({ memory });
    await live.isUp();
    await live.text("hi");
    await live.hangUp();
    const practice = await open({ memory, photon: live.photon });
    await practice.hangUp();
    await practice.connect("practice");
    await practice.isUp();
    // The owner has texted before, so this conversation can start by itself.
    await practice.receive("help");
    await practice.until(() => expect(live.photon.texts.at(-1)).toContain("Text me what you want, such as"));
    expect(live.photon.texts).toHaveLength(2);
    expect(memory.value).toMatchObject({ sent: { live: {}, practice: {} } });
  });

  it("does not take a YES or a NO for a question that had not reached the phone", async () => {
    const { photon, isUp, text, purchases, until, phoneHears, heard } = await open();
    await isUp();
    await text("keyboard");
    // Sent while the next question was on its way.
    const before = photon.now;
    await text("no");
    expect(heard().at(-1)).toContain('"Keyboard two"');
    expect(await text("no", { at: before + 100 })).toEqual([expect.stringMatching(/^Our texts crossed\. "Keyboard two" for \$[\d.]+ is still waiting for your YES or NO\.$/)]);
    expect((await purchases())[0]).toMatchObject({ state: "awaiting_approval", approval: null });
    // More from the same moment is no answer to that either.
    photon.receive("yes", { at: before + 200 });
    photon.receive("yes", { at: before + 300 });
    expect(await text("help")).toEqual([expect.stringContaining("I only buy after your YES.")]);
    expect((await purchases())[0]?.approval).toBeNull();
    await text("yes");
    await phoneHears(/^Pay \$/);
    await until(async () => expect((await purchases()).filter(({ approval }) => approval !== null)).toHaveLength(1));
  });

  it("does not take a YES to what the agent said for one to the question that has yet to follow", async () => {
    const helper: TextHelper = { name: "Claude", agentId: "agent-helper", answer: async () => "There is a nicer one for $70." };
    const { photon, isUp, text, until, claudeAsks, purchases, conversation, heard, phoneHears } = await open({ helper: () => helper });
    await isUp();
    await text("hello there");
    await claudeAsks("one");
    await phoneHears(/^Claude wants to buy[^]*"Keyboard one"/);
    // From here on, the short question that follows the agent's words does not get through.
    photon.failures.push(...Array.from({ length: 50 }, () => ({ status: 503, code: "UPSTREAM_UNAVAILABLE", onlyFor: /still waiting/ })));
    photon.receive("is there a nicer one?");
    await until(() => expect(photon.requests.at(-1)?.content.text).toMatch(/^"Keyboard one" for \$56\.00 is still waiting/));
    expect(photon.texts.at(-1)).toBe("Claude: There is a nicer one for $70.");
    photon.receive("yes");
    await until(() => expect(conversation()).toMatchObject({ working: false, messages: expect.arrayContaining([expect.objectContaining({ from: "owner", text: "yes" })]) }));
    expect((await purchases())[0]).toMatchObject({ state: "awaiting_approval", approval: null });
    expect(heard().at(-1)).toMatch(/^Our texts crossed\. "Keyboard one" for \$56\.00/);
    photon.failures.length = 0;
    await text("yes");
    expect((await purchases())[0]?.approval).toBeNull();
    await text("yes");
    await phoneHears(/^Pay \$56/);
  });

  it("asks again when the question was not delivered", async () => {
    const { world, photon, isUp, text, status, until, phoneHears } = await open();
    await isUp();
    await text("keyboard");
    // The text that asks again can be lost as well.
    for (const attempt of [1, 2]) {
      photon.failLast();
      await until(() => expect(status()).toMatchObject({ state: "trouble", problem: "My last text did not reach your phone. Photon says: RECIPIENT_UNREACHABLE." }));
      world.now += 60_000;
      expect(await text("yes"), `attempt ${attempt}`).toEqual(['Our texts crossed. "Keyboard one" for $56.00 is still waiting for your YES or NO.']);
      // The phone has the text a moment before the answer to the request is back.
      await until(() => expect(status()?.state).toBe("connected"));
    }
    await text("yes");
    await phoneHears(/^Pay \$56/);
  });

  it("leaves out the one text that the service refuses, and goes on", async () => {
    const { photon, isUp, status, receive, until, text } = await open();
    await isUp();
    await text("hi");
    photon.failures.push({ status: 422, code: "INVALID_CONTENT" });
    await receive("help");
    await until(() => expect(status()?.problem).toBe("Photon did not accept one of my texts (INVALID_CONTENT)."));
    expect(await text("thanks")).toEqual([expect.stringContaining("Any time.")]);
    await until(() => expect(status()).toMatchObject({ state: "connected", problem: null }));
  });

  it("says what is wrong with the key, and works once it is right", async () => {
    const photon = await startFakePhoton();
    onTestFinished(() => photon.close());
    photon.key = "another-key";
    const { status, until, isUp, text } = await open({ photon });
    await until(() => expect(status()).toMatchObject({ state: "trouble", problem: "Photon does not accept BrowserNet's key. Put a new one into .env as PHOTON_API_KEY, then start BrowserNet again." }));
    photon.key = PHOTON_KEY;
    await isUp();
    expect(await text("hi")).toHaveLength(1);
  });

  it("asks for words when it gets a picture, and leaves reactions alone", async () => {
    const { photon, isUp, text, conversation } = await open();
    await isUp();
    photon.receive("", { content: { type: "reaction", reaction: "like" } });
    expect(await text("", { content: { type: "attachment", attachmentId: "pho_att_1" } })).toEqual(["I can only read words. Please type it."]);
    expect(await text("", { content: { type: "group", parts: [{ type: "attachment", attachmentId: "pho_att_1" }, { type: "text", format: "xml", text: '<effect name="big">thanks</effect>' }] } })).toEqual([expect.stringContaining("Any time.")]);
    expect(conversation().messages.at(-2)?.text).toBe("thanks");
  });

  it("passes over what it cannot read, and reports it", async () => {
    const { photon, isUp, text, reports } = await open();
    await isUp();
    photon.push("message.received", { id: "pho_msg_broken" });
    // Photon's own package lets this one through.
    photon.receive("hi", { withoutReceiver: true });
    expect(await text("hi")).toHaveLength(1);
    const report = ["could not read something from the phone", expect.any(Error)];
    expect(reports.splice(0)).toEqual([...report, ...report]);
  });

  it("shows that the owner's agent is writing", async () => {
    let finish: () => void = () => undefined;
    const helper: TextHelper = { name: "Claude", agentId: "agent-helper", answer: () => new Promise((resolve) => (finish = () => resolve("What color?"))) };
    const { photon, isUp, until } = await open({ helper: () => helper });
    await isUp();
    photon.receive("a keyboard");
    await until(() => expect(photon.requests.map(({ content }) => content)).toEqual([{ type: "typing", active: true }]));
    finish();
    await until(() => expect(photon.texts).toEqual(["Claude: What color?"]));
  });
});

/** The service passes texts on side by side, so one that follows at once can arrive first. */
describe("the order in which texts arrive", () => {
  /** A line whose conversation says what the test says, on a clock that the test moves. */
  async function bare() {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const startsAt = performance.now();
    const log: [seconds: number, what: string][] = [];
    const note = (what: string): unknown => log.push([Math.round((performance.now() - startsAt) / 1_000), what]);
    const messages: TextConversation["messages"] = [];
    const listeners = new Set<() => void>();
    let saved = newLineState("account", 1, { spaceId: "space", senderId: "agent" });
    let handle: (item: PhoneItem) => Promise<void> = async () => undefined;
    let typed: Promise<void> = Promise.resolve();
    const connect = () =>
      openPhoneLine({
        texts: { conversation: () => ({ messages, working: true, answeredBy: null, phone: null }), take: async () => undefined, onChange: (listener) => (listeners.add(listener), () => void listeners.delete(listener)) },
        service: {
          account: "account",
          gapMs: 2_000,
          check: async () => undefined,
          seat: async () => ({ id: null, number: null }),
          release: async () => undefined,
          listen: (_, take, signal) => ((handle = take), new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)))),
          send: async (_, text) => (note(text), { id: `sent-${log.length}`, at: Date.now() }),
          showTyping: async () => (await typed, void note("typing")),
        },
        owner: OWNER_NUMBER,
        number: null,
        conversation: "live",
        aside: (text) => (text === "CODE" ? "Your code is 1234." : null),
        store: { load: async () => structuredClone(saved), save: async (value) => void (saved = structuredClone(value)) },
      });
    const say = (text: string): void => {
      messages.push({ id: text, at: new Date(Date.now() + messages.length).toISOString(), from: "browsernet", text });
      for (const listener of listeners) listener();
    };
    const receive = (text: string): Promise<void> => handle({ cursor: 2, event: { kind: "text", id: text, from: OWNER_NUMBER, isForgeable: false, thread: { spaceId: "space", senderId: "agent" }, text, at: Date.now() } });
    /** Signs of typing take until the returned function is called. */
    const holdTyping = (): (() => void) => {
      let end = (): void => undefined;
      typed = new Promise((resolve) => (end = resolve));
      return end;
    };
    let line = await connect();
    onTestFinished(() => line.close());
    const restart = async (): Promise<void> => {
      await line.close();
      line = await connect();
    };
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    return { log, say, receive, holdTyping, restart, pass, line: () => line, saved: () => saved };
  }

  it("is the order in which they were sent, because some time passes in between, whatever they are about", async () => {
    const { log, say, pass, line } = await bare();
    say("one");
    say("two");
    void line().sendAside("Your code is 1234.");
    say("three");
    await pass(10_000);
    say("four");
    await pass(0);
    expect(log).toEqual([[0, "one"], [2, "Your code is 1234."], [4, "two"], [6, "three"], [10, "four"]]);
  });

  it("holds after a restart as well", async () => {
    const { log, say, pass, restart } = await bare();
    say("one");
    await pass(0);
    await restart();
    say("two");
    await pass(3_000);
    expect(log).toEqual([[0, "one"], [2, "two"]]);
  });

  it("puts a sign of typing before the text that ends it, even one that was asked for while the text waited", async () => {
    const { log, say, receive, holdTyping, pass } = await bare();
    say("one");
    say("two");
    await pass(1_000);
    const arrives = holdTyping();
    await receive("and quiet");
    await pass(4_000);
    expect(log).toEqual([[0, "one"]]);
    arrives();
    await pass(0);
    expect(log).toEqual([[0, "one"], [5, "typing"], [5, "two"]]);
  });

  it("does not lose the answer to a text when the connection ends while that answer waits", async () => {
    const { log, say, receive, restart, pass, saved } = await bare();
    say("one");
    await pass(0);
    const isLost = expect(receive("CODE")).rejects.toThrow();
    await pass(1_000);
    await restart();
    await isLost;
    expect(saved()).toMatchObject({ cursor: 1 });
    void receive("CODE");
    await pass(3_000);
    expect(log.map(([, what]) => what)).toEqual(["one", "Your code is 1234."]);
    expect(saved()).toMatchObject({ cursor: 2 });
  });

  it("does not hold up the end of the connection", async () => {
    const { log, say, pass, line } = await bare();
    say("one");
    say("two");
    await pass(0);
    await line().close();
    await pass(10_000);
    expect(log).toEqual([[0, "one"]]);
  });
});

describe("a place at Photon", () => {
  async function openService() {
    const photon = await startFakePhoton();
    onTestFinished(() => photon.close());
    const service = createPhotonService({ projectId: PROJECT, apiKey: new Secret(PHOTON_KEY), baseUrl: photon.url, gapMs: 0 });
    return { photon, service, signal: AbortSignal.timeout(10_000) };
  }

  it("is made for a new number, found for one that has it already, and given back", async () => {
    const { photon, service, signal } = await openService();
    // The one to find is not on the first page.
    for (const other of ["+14155550101", "+14155550102", "+14155550103"]) photon.addSeat(other);
    const seat = await service.seat(OWNER_NUMBER, signal);
    expect(seat).toEqual({ id: "pho_asg_4", number: LINE_NUMBER });
    expect(await service.seat(OWNER_NUMBER, signal)).toEqual(seat);
    expect(photon.seats).toHaveLength(4);
    await service.release("pho_asg_4", signal);
    expect(photon.seats.map(({ handle }) => handle)).not.toContain(OWNER_NUMBER);
    // Somebody may have done it in the dashboard already.
    await service.release("pho_asg_4", signal);
  });

  it("can be used without knowing its number when the key may not look", async () => {
    const { photon, service, signal } = await openService();
    photon.addSeat(OWNER_NUMBER);
    photon.permissions.delete("platforms:read");
    expect(await service.seat(OWNER_NUMBER, signal)).toEqual({ id: null, number: null });
  });

  it.each([
    [{ status: 409, code: "SHARED_LINE_CAP_EXCEEDED" }, "BrowserNet's Photon plan has no room for another phone."],
    [{ status: 503, code: "SHARED_LINE_POOL_EXHAUSTED" }, "Photon has no free number to text right now. Try again later."],
    [{ status: 422, code: "VALIDATION_FAILED" }, "Photon does not accept this number or email. Check that it is right."],
    [{ status: 409, code: "IMESSAGE_MODE_DEDICATED" }, "Photon has a problem (IMESSAGE_MODE_DEDICATED)."],
  ])("is not to be had: %j", async (full, message) => {
    const { photon, service, signal } = await openService();
    photon.full = full;
    await expect(service.seat(OWNER_NUMBER, signal)).rejects.toThrow(message);
    photon.permissions.delete("platforms:write");
    await expect(service.seat(OWNER_NUMBER, signal)).rejects.toThrow("It needs the permissions project:read, project:write, platforms:read and platforms:write.");
  });

  it("says so when Photon cannot be reached", async () => {
    const { service } = await openService();
    await expect(service.seat(OWNER_NUMBER, AbortSignal.abort(new DOMException("It took too long", "TimeoutError")))).rejects.toThrow("I cannot reach Photon. Check the internet connection.");
  });
});

it("reads a number or an address in the one form that the service uses, and shows only a hint of it", () => {
  expect(readOwner(" +1 (415) 555-0100 ")).toBe("+14155550100");
  expect(readOwner("Sam@Example.com")).toBe("sam@example.com");
  expect(readOwner("415-555-0100")).toBe("+14155550100");
  expect(readOwner("1 415 555 0100")).toBe("+14155550100");
  expect(readOwner("+44 7700 900123")).toBe("+447700900123");
  for (const wrong of ["07700 900123", "555-0100", "", "+1", "sam"]) expect(readOwner(wrong)).toBeNull();
  expect(hintAt("+14155550100")).toBe("+1 ... 0100");
  // Two digits, and three.
  expect(hintAt("+447700900123")).toBe("+44 ... 0123");
  expect(hintAt("+353201234567")).toBe("+353 ... 4567");
  expect(hintAt("sam@example.com")).toBe("s***@example.com");
});
