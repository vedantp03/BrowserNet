import { Secret } from "@browsernet/contracts";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createPhotonService, newLineState, openPhoneHub, openPhoneLine, type PhoneEvent, type PhoneHub, type PhoneItem } from "../src/index.ts";
import { LINE_NUMBER, PHOTON_KEY, PROJECT, startFakePhoton } from "./fake-photon.ts";
import { open as openTexts, World } from "./world.ts";

const ANN = "+14155550111";
const BEN = "+14155550122";
const CAT = "+14155550133";

const until = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 10_000, interval: 5 });

interface Setup {
  members?: string[];
  memory?: { value: unknown };
  photon?: Awaited<ReturnType<typeof startFakePhoton>>;
  onOther?: (event: PhoneEvent) => Promise<void>;
  clock?: () => number;
}

async function open({ members = [ANN, BEN], memory = { value: null }, photon: given, onOther, clock }: Setup = {}) {
  const photon = given ?? (await startFakePhoton());
  const people = new Set(members);
  const others: PhoneEvent[] = [];
  const reports: string[] = [];
  let hub: PhoneHub | null = null;
  const start = async (): Promise<PhoneHub> =>
    (hub = await openPhoneHub({
      service: createPhotonService({ projectId: PROJECT, apiKey: new Secret(PHOTON_KEY), baseUrl: photon.url, gapMs: 0 }),
      store: { load: async () => structuredClone(memory.value), save: async (value) => void (memory.value = JSON.parse(JSON.stringify(value))) },
      hasLine: (owner) => people.has(owner),
      onOther:
        onOther ??
        (async (event) => {
          others.push(event);
        }),
      retryMs: 5,
      report: (context) => reports.push(context),
      ...(clock && { clock }),
    }));
  await start();
  onTestFinished(async () => {
    await hub?.close();
    if (given === undefined) await photon.close();
  });
  await until(() => expect(photon.subscriptions.length).toBeGreaterThan(0));

  /** Listens for one person, and keeps what comes. */
  function join(owner: string, cursor = 0, work: (item: PhoneItem) => Promise<void> = async () => undefined) {
    if (hub === null) throw new Error("There is no connection");
    const items: PhoneItem[] = [];
    const leaving = new AbortController();
    const ended = hub.serviceFor(owner).listen(cursor, async (item) => {
      await work(item);
      items.push(item);
    }, leaving.signal);
    onTestFinished(async () => {
      leaving.abort();
      await ended.catch(() => undefined);
    });
    const texts = (): unknown[] => items.flatMap(({ event }) => (event?.kind === "text" ? [event.text] : []));
    const kinds = (): unknown[] => items.map(({ event }) => event?.kind ?? null);
    return { items, texts, kinds, ended, leave: async () => (leaving.abort(), ended) };
  }
  return { photon, people, others, reports, memory, join, restart: async () => (await hub?.close(), start()), hub: () => hub as PhoneHub };
}

const cursorOf = (memory: { value: unknown }): unknown => (memory.value as { cursor: number } | null)?.cursor;

describe("one connection for everybody", () => {
  it("gives everybody their own texts, and the texts of strangers to nobody", async () => {
    const { photon, join, others } = await open();
    const [ann, ben] = [join(ANN), join(BEN)];
    await until(() => expect([ann.kinds(), ben.kinds()]).toEqual([[null], [null]]));
    photon.receive("from ann", { from: ANN });
    photon.receive("from cat", { from: CAT });
    photon.receive("from ben", { from: BEN });
    photon.receive("in a group", { from: ANN, kind: "group" });
    await until(() => expect([ann.texts(), ben.texts(), others.length]).toEqual([["from ann"], ["from ben"], 1]));
    expect(others).toEqual([expect.objectContaining({ kind: "text", from: CAT, text: "from cat" })]);
    expect(photon.subscriptions).toHaveLength(1);
  });

  it("does not let anybody wait for somebody else's text", async () => {
    const { photon, join, memory } = await open();
    let finish: () => void = () => undefined;
    const busy = new Promise<void>((resolve) => (finish = resolve));
    const ann = join(ANN, 0, async ({ event }) => (event === null ? undefined : busy));
    const ben = join(BEN);
    await until(() => expect(ben.kinds()).toEqual([null]));
    photon.receive("slow", { from: ANN });
    for (const text of ["one", "two", "three"]) photon.receive(text, { from: BEN });
    await until(() => expect(ben.texts()).toEqual(["one", "two", "three"]));
    // Ann's text is still open, so a restart has to start before it.
    const [held] = [cursorOf(memory)];
    finish();
    await until(() => expect(ann.texts()).toEqual(["slow"]));
    await until(() => expect(cursorOf(memory)).toBeGreaterThan(Number(held)));
  });

  it("brings what was not dealt with again after a restart, and only that", async () => {
    const { photon, join, memory, restart } = await open();
    const ann = join(ANN, 0, async ({ event }) => {
      if (event !== null) throw new Error("It broke");
    });
    const ben = join(BEN);
    await until(() => expect(ben.kinds()).toEqual([null]));
    photon.receive("lost?", { from: ANN });
    photon.receive("done", { from: BEN });
    await expect(ann.ended).rejects.toThrow("It broke");
    await until(() => expect(ben.texts()).toEqual(["done"]));
    const saved = cursorOf(memory);
    const benAt = ben.items.at(-1)?.cursor ?? 0;
    expect(benAt).toBeGreaterThan(Number(saved));
    await ben.leave();
    await restart();
    const [annAgain, benAgain] = [join(ANN), join(BEN, benAt)];
    await until(() => expect(annAgain.texts()).toEqual(["lost?"]));
    photon.receive("next", { from: BEN });
    await until(() => expect(benAgain.texts()).toEqual(["next"]));
    await until(() => expect(cursorOf(memory)).toBeGreaterThan(benAt));
  });

  it("keeps the texts of somebody whose line is not open yet, up to a limit", async () => {
    const { photon, join, reports, memory } = await open();
    const ben = join(BEN);
    await until(() => expect(ben.kinds()).toEqual([null]));
    for (let i = 0; i < 205; i += 1) photon.receive(`text ${i}`, { from: ANN });
    photon.receive("last", { from: BEN });
    await until(() => expect(ben.texts()).toEqual(["last"]));
    await until(() => expect(reports).toEqual(Array.from({ length: 5 }, () => "left out a text, because too many were waiting")));
    const ann = join(ANN);
    await until(() => expect(ann.texts()).toHaveLength(200));
    // After a restart, the first ones were dealt with long ago, and the last one is what they want now.
    expect([ann.texts()[0], ann.texts().at(-1)]).toEqual(["text 5", "text 204"]);
    await until(() => expect(cursorOf(memory)).toBe(ben.items.at(-1)?.cursor));
  });

  it("tells everybody when the connection is gone and when it is back, and loses nothing", async () => {
    const { photon, join } = await open();
    const [ann, ben] = [join(ANN), join(BEN)];
    await until(() => expect([ann.kinds(), ben.kinds()]).toEqual([[null], [null]]));
    photon.key = "another";
    photon.cutOff();
    photon.receive("meanwhile", { from: ANN });
    await until(() => expect(ben.items.at(-1)?.event).toMatchObject({ kind: "cut_off", error: { message: expect.stringContaining("PHOTON_API_KEY") } }));
    photon.key = PHOTON_KEY;
    await until(() => expect(ann.texts()).toEqual(["meanwhile"]));
    await until(() => expect(ben.items.at(-1)?.event).toBeNull());
  });

  it("forgets what waits for somebody who has left", async () => {
    const { photon, join, memory, hub, people, others } = await open();
    const ben = join(BEN);
    await until(() => expect(ben.kinds()).toEqual([null]));
    photon.receive("waits", { from: ANN });
    photon.receive("done", { from: BEN });
    await until(() => expect(ben.texts()).toEqual(["done"]));
    const at = ben.items.at(-1)?.cursor;
    expect(cursorOf(memory)).toBeLessThan(at ?? 0);
    people.delete(ANN);
    hub().forget(ANN);
    await until(() => expect(cursorOf(memory)).toBe(at));
    photon.receive("still me", { from: ANN });
    await until(() => expect(others).toEqual([expect.objectContaining({ text: "still me" })]));
  });

  it("does not let somebody whose line never opens hold everybody back for ever", async () => {
    const time = { now: Date.now() };
    const { photon, join, memory, reports } = await open({ clock: () => time.now });
    const ben = join(BEN);
    await until(() => expect(ben.kinds()).toEqual([null]));
    photon.receive("nobody hears this", { from: ANN });
    photon.receive("one", { from: BEN });
    await until(() => expect(ben.texts()).toEqual(["one"]));
    expect(cursorOf(memory)).toBeLessThan(ben.items.at(-1)?.cursor ?? 0);
    time.now += 25 * 60 * 60_000;
    photon.receive("two", { from: BEN });
    await until(() => expect(cursorOf(memory)).toBe(ben.items.at(-1)?.cursor));
    expect(ben.texts()).toEqual(["one", "two"]);
    expect(reports).toEqual(["left out a text, because nobody dealt with it for a day"]);
  });

  it("says so when the connection does not come back, and since when", async () => {
    let now = 1_000;
    const { photon, reports, join, hub } = await open({ clock: () => now });
    const ann = join(ANN);
    await until(() => expect(ann.kinds()).toEqual([null]));
    expect(hub().cutOffSince()).toBeNull();
    photon.key = "another";
    photon.cutOff();
    await until(() => expect(hub().cutOffSince()).toBe(1_000));
    now = 2_000;
    await until(() => expect(reports).toEqual(["nobody's texts get through. This goes on trying"]));
    expect(hub().cutOffSince()).toBe(1_000);
    photon.key = PHOTON_KEY;
    photon.receive("back", { from: ANN });
    await until(() => expect(ann.texts()).toEqual(["back"]));
    expect(hub().cutOffSince()).toBeNull();
  });

  it("starts a new account's stream from now", async () => {
    const memory = { value: { account: "another project", cursor: 7 } };
    const { photon } = await open({ memory });
    expect(photon.subscriptions).toEqual([0]);
  });

  it("goes on with what is new when the service no longer has what came in before", async () => {
    const { photon, join, reports, memory, restart } = await open();
    await until(() => expect(cursorOf(memory)).toBe(40));
    photon.receive("long ago", { from: ANN });
    photon.receive("also long ago", { from: ANN });
    photon.keptFrom = 44;
    memory.value = { account: PROJECT, cursor: 40 };
    await restart();
    const ann = join(ANN);
    await until(() => expect(ann.kinds()).toEqual([null]));
    expect(reports).toEqual(["could not read something from the phones"]);
    photon.receive("hello again", { from: ANN });
    await until(() => expect(ann.texts()).toEqual(["hello again"]));
    // The next connection starts from there.
    await until(() => expect(cursorOf(memory)).toBe(46));
    const before = photon.subscriptions.length;
    photon.cutOff();
    await until(() => expect(photon.subscriptions.slice(before)).toEqual([46]));
  });

  it("goes on when a stranger's text cannot be dealt with", async () => {
    const { photon, join, reports, memory } = await open({ onOther: () => Promise.reject(new Error("no")) });
    const ann = join(ANN);
    await until(() => expect(ann.kinds()).toEqual([null]));
    photon.receive("x", { from: CAT });
    photon.receive("mine", { from: ANN });
    await until(() => expect(ann.texts()).toEqual(["mine"]));
    expect(reports).toEqual(["could not deal with a text"]);
    await until(() => expect(cursorOf(memory)).toBe(ann.items.at(-1)?.cursor));
  });
});

describe("two people's lines on one connection", () => {
  async function talk() {
    const { photon, hub, others, people } = await open();
    const lineFor = async (owner: string, aside?: (text: string) => string | null) => {
      const world = new World();
      const texts = await openTexts(world);
      const memory: { value: unknown } = { value: null };
      const line = await openPhoneLine({
        texts: texts.shopper(),
        service: hub().serviceFor(owner),
        owner,
        number: LINE_NUMBER,
        conversation: "play",
        store: { load: async () => memory.value, save: async (value) => void (memory.value = value) },
        retryMs: 5,
        ...(aside && { aside }),
      });
      onTestFinished(() => line.close());
      await until(() => expect(line.status().state).toBe("waiting"));
      return { line, memory, said: () => texts.conversation().messages.map(({ text }) => text) };
    };
    return { photon, hub, others, people, lineFor };
  }

  it("answers each on their own phone", async () => {
    const { photon, lineFor } = await talk();
    const [ann, ben] = [await lineFor(ANN), await lineFor(BEN)];
    expect(await ann.line.sendAside("too early")).toBeNull();
    photon.receive("wireless keyboard", { from: ANN });
    await until(() => expect(photon.textsTo(ANN).at(-1)).toContain("Buy it?"));
    expect(photon.textsTo(BEN)).toEqual([]);
    expect(ben.said()).toEqual([]);
    photon.receive("YES", { from: BEN });
    await until(() => expect(photon.textsTo(BEN)).toHaveLength(1));
    expect(photon.textsTo(BEN)[0]).not.toContain("Pay");
    expect(ann.said()).not.toContain("YES");
  });

  it("tells only the one whose text did not arrive", async () => {
    const { photon, lineFor, others } = await talk();
    const [ann, ben] = [await lineFor(ANN), await lineFor(BEN)];
    photon.receive("hi", { from: BEN });
    await until(() => expect(photon.textsTo(BEN)).toHaveLength(1));
    photon.receive("hi", { from: ANN });
    await until(() => expect(photon.textsTo(ANN)).toHaveLength(1));
    photon.failLast();
    await until(() => expect(ann.line.status()).toMatchObject({ state: "trouble", problem: expect.stringContaining("did not reach your phone") }));
    expect(ben.line.status()).toMatchObject({ state: "connected", problem: null });
    // Whoever signs people in sent texts too, and has to hear of it.
    expect(others).toEqual([expect.objectContaining({ kind: "undelivered" })]);
  });

  it("keeps what is not for the conversation out of it", async () => {
    const { photon, lineFor } = await talk();
    const ann = await lineFor(ANN, (text) => (text === "1234" ? "Not here." : null));
    photon.receive("hi", { from: ANN });
    await until(() => expect(photon.textsTo(ANN)).toHaveLength(1));
    photon.receive("1234", { from: ANN });
    await until(() => expect(photon.textsTo(ANN).at(-1)).toBe("Not here."));
    expect(await ann.line.sendAside("Your code is 1234.")).toEqual(expect.any(String));
    expect(photon.textsTo(ANN).at(-1)).toBe("Your code is 1234.");
    expect(ann.said().join("\n")).not.toMatch(/1234|Not here/);
  });

  it("goes on where somebody's first text was dealt with elsewhere", async () => {
    const { photon, hub, others, people } = await talk();
    people.delete(ANN);
    photon.receive("Hello BrowserNet", { from: ANN });
    await until(() => expect(others).toHaveLength(1));
    const [first] = others;
    if (first?.kind !== "text") throw new Error("There was no text");
    people.add(ANN);
    const texts = await openTexts(new World());
    let saved = newLineState(PROJECT, hub().latest(), first.thread);
    const line = await openPhoneLine({ texts: texts.shopper(), service: hub().serviceFor(ANN), owner: ANN, number: LINE_NUMBER, conversation: "play", store: { load: async () => saved, save: async (value) => void (saved = value) }, retryMs: 5 });
    onTestFinished(() => line.close());
    await until(() => expect(line.status().state).toBe("connected"));
    photon.receive("hi", { from: ANN });
    await until(() => expect(photon.textsTo(ANN)).toHaveLength(1));
    expect(texts.conversation().messages.map(({ text }) => text)).toEqual(["hi", expect.anything()]);
  });
});
