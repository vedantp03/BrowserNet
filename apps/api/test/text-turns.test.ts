import { HelperError } from "@browsernet/texting";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTextTurns } from "../src/text-turns.ts";

const NEVER = new AbortController().signal;
let chosen: string | null;
beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  chosen = "agent_1";
});
afterEach(() => vi.useRealTimers());

/** Long after the start. */
function open() {
  const turns = createTextTurns({ isChosen: (id) => id === chosen, instructions: "Be nice.", answerMs: 240_000 });
  vi.setSystemTime(Date.now() + 3_600_000);
  return turns;
}
/** Settled or not, without waiting for it. */
function watch<T>(work: Promise<T>) {
  const seen: { value?: T; error?: unknown } = {};
  work.then(
    (value) => (seen.value = value),
    (error: unknown) => (seen.error = error),
  );
  return seen;
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("texts for an agent that comes for them", () => {
  it("go to the one that waits, and its answer comes back", async () => {
    const turns = open();
    const next = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    await pass(0);
    const turn = next.value?.turn;
    expect(turn).toMatchObject({ text: "a mug", instructions: "Be nice.", expiresAt: new Date(1_000_000 + 3_600_000 + 240_000).toISOString() });
    expect(turns.answer("agent_1", turn?.id ?? "", { text: "Here.", isProblem: false })).toBe(true);
    await pass(0);
    expect(said.value).toBe("Here.");
    // It is over.
    expect(turns.answer("agent_1", turn?.id ?? "", { text: "Again.", isProblem: false })).toBe(false);
  });

  it("wait for an agent that is between two questions", async () => {
    const turns = open();
    const first = watch(turns.next("agent_1", { waitMs: 1_000 }, NEVER));
    await pass(1_000);
    expect(first.value).toEqual({ isChosen: true, turn: null, isOver: false });
    expect(turns.isListening("agent_1")).toBe(true);
    void turns.ask("agent_1", "a mug", NEVER).catch(() => undefined);
    await pass(5_000);
    expect((await turns.next("agent_1", { waitMs: 25_000 }, NEVER)).turn?.text).toBe("a mug");
  });

  it("are not kept for an agent that is not there", async () => {
    const turns = open();
    await expect(turns.ask("agent_1", "a mug", NEVER)).rejects.toMatchObject({ isAway: true, message: expect.stringContaining("cannot be reached") });
    // It was there a moment ago, and does not come back.
    void turns.next("agent_1", { waitMs: 10 }, NEVER);
    await pass(10);
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    await pass(19_000);
    expect(said).toEqual({});
    await pass(3_000);
    expect(said.error).toMatchObject({ isAway: true });
    await pass(60_000);
    expect(turns.isListening("agent_1")).toBe(false);
  });

  it("wait for an agent that has to come back because BrowserNet has started anew", async () => {
    const turns = createTextTurns({ isChosen: (id) => id === chosen, instructions: "", answerMs: 240_000 });
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    expect(turns.isListening("agent_1")).toBe(false);
    await pass(8_000);
    expect((await turns.next("agent_1", { waitMs: 25_000 }, NEVER)).turn?.text).toBe("a mug");
    expect(said).toEqual({});
    turns.forget("agent_1");
    const nobody = watch(turns.ask("agent_1", "a mug", NEVER));
    // Every update cuts all connections, and an agent that tries less and less often needs its time.
    await pass(50_000);
    expect(nobody).toEqual({});
    await pass(3_000);
    expect(nobody.error).toMatchObject({ isAway: true });
  });

  it("are given up on when the agent falls silent in the middle, and not while it still does something", async () => {
    const turns = open();
    void turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    for (let i = 0; i < 4; i += 1) {
      await pass(60_000 - 5_000);
      turns.heard("agent_1");
    }
    expect(said).toEqual({});
    await pass(92_000);
    expect(said.error).toMatchObject({ isAway: true, message: expect.stringContaining("went away") });
  });

  it("are handed out again when whoever took one hung up, and only then", async () => {
    const turns = open();
    const [one, two] = [new AbortController(), new AbortController()];
    const second = watch(turns.next("agent_1", { waitMs: 25_000 }, two.signal));
    // The connection of an earlier one may be gone without anybody knowing, so the latest gets it.
    const first = watch(turns.next("agent_1", { waitMs: 25_000 }, one.signal));
    void turns.ask("agent_1", "a mug", NEVER).catch(() => undefined);
    await pass(0);
    expect(first.value?.turn?.text).toBe("a mug");
    // Two windows of the same agent do not both work on it.
    expect(second).toEqual({});
    await pass(25_000);
    expect(second.value).toEqual({ isChosen: true, turn: null, isOver: false });

    const third = new AbortController();
    void turns.next("agent_1", { waitMs: 25_000 }, third.signal).catch(() => undefined);
    third.abort();
    await pass(0);
    expect((await turns.next("agent_1", { waitMs: 25_000 }, NEVER)).turn?.id).toBe(first.value?.turn?.id);
  });

  describe("for an agent that says what it works on", () => {
    const waitMs = 25_000;
    async function taken() {
      const turns = open();
      const stop = new AbortController();
      const next = watch(turns.next("agent_1", { waitMs, workingOn: null }, NEVER));
      const said = watch(turns.ask("agent_1", "a mug", stop.signal));
      await pass(0);
      return { turns, said, stop, id: next.value?.turn?.id ?? "" };
    }

    it("come again at once when they got lost on their way", async () => {
      const { turns, id } = await taken();
      expect((await turns.next("agent_1", { waitMs, workingOn: null }, NEVER)).turn?.id).toBe(id);
      const again = watch(turns.next("agent_1", { waitMs, workingOn: id }, NEVER));
      await pass(waitMs);
      expect(again.value).toEqual({ isChosen: true, turn: null, isOver: false });
    });

    it("end where it works as soon as the owner has moved on, and it can take the next one", async () => {
      const { turns, stop, id } = await taken();
      const waiting = watch(turns.next("agent_1", { waitMs, workingOn: id }, NEVER));
      stop.abort(new Error("moved on"));
      await pass(0);
      expect(waiting.value).toEqual({ isChosen: true, turn: null, isOver: true });
      // It may only ask after that.
      expect(await turns.next("agent_1", { waitMs, workingOn: id }, NEVER)).toEqual({ isChosen: true, turn: null, isOver: true });
      void turns.ask("agent_1", "a kettle", NEVER).catch(() => undefined);
      expect(await turns.next("agent_1", { waitMs, workingOn: id }, NEVER)).toMatchObject({ turn: { text: "a kettle" }, isOver: true });
    });

    it("end where it works when the owner has chosen somebody else", async () => {
      const { turns, id } = await taken();
      const waiting = watch(turns.next("agent_1", { waitMs, workingOn: id }, NEVER));
      chosen = "agent_2";
      turns.refresh();
      await pass(0);
      expect(waiting.value).toEqual({ isChosen: false, turn: null, isOver: true });
    });

    it("are kept through a break of the connection, and not for one that has gone for good", async () => {
      const { turns, said, id } = await taken();
      const hangUp = async () => {
        const connection = new AbortController();
        void turns.next("agent_1", { waitMs, workingOn: id }, connection.signal).catch(() => undefined);
        await pass(2_000);
        connection.abort();
      };
      await hangUp();
      await pass(40_000);
      expect([said, turns.isListening("agent_1")]).toEqual([{}, true]);
      await hangUp();
      await pass(47_000);
      expect(said.error).toMatchObject({ isAway: true, message: expect.stringContaining("went away") });
    });

    it("are given up on sooner when it falls silent without hanging up, as a computer does that goes to sleep", async () => {
      const { said } = await taken();
      await pass(43_000);
      expect(said).toEqual({});
      await pass(4_000);
      expect(said.error).toMatchObject({ isAway: true, message: expect.stringContaining("went away") });
    });

    it("are waited for as long as it says that it works on them", async () => {
      const { turns, said, id } = await taken();
      for (let i = 0; i < 8; i += 1) {
        void turns.next("agent_1", { waitMs, workingOn: id }, NEVER);
        await pass(waitMs);
      }
      expect(said).toEqual({});
      expect(turns.answer("agent_1", id, { text: "Here.", isProblem: false })).toBe(true);
      // The first confirmation may have got lost. Another answer to the same text is another matter.
      expect(turns.answer("agent_1", id, { text: "Here.", isProblem: false })).toBe(true);
      expect(turns.answer("agent_1", id, { text: "Or this.", isProblem: false })).toBe(false);
      await pass(0);
      expect(said.value).toBe("Here.");
    });
  });

  it("come again when an agent asks for the next one without having answered, which it may do at the same moment", async () => {
    const turns = open();
    const lost = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    await pass(0);
    const id = lost.value?.turn?.id ?? "";
    const again = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    await pass(1_000);
    expect(again).toEqual({});
    await pass(2_000);
    expect(again.value?.turn?.id).toBe(id);

    const both = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    turns.answer("agent_1", id, { text: "Here.", isProblem: false });
    await pass(5_000);
    expect([said.value, both]).toEqual(["Here.", {}]);
  });

  it("go to the other window of an agent when the first has fallen silent with one", async () => {
    const turns = open();
    const other = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    const first = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    void turns.ask("agent_1", "a mug", NEVER).catch(() => undefined);
    await pass(25_000);
    expect(other.value?.turn).toBeNull();
    let next = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    for (let i = 0; i < 4 && next.value?.turn == null; i += 1) {
      await pass(25_000);
      if (next.value?.turn === null) next = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    }
    expect(next.value?.turn?.id).toBe(first.value?.turn?.id);
  });

  it("wait a moment for an agent whose connection has just ended", async () => {
    const turns = open();
    const connection = new AbortController();
    void turns.next("agent_1", { waitMs: 25_000 }, connection.signal).catch(() => undefined);
    connection.abort();
    await pass(3_000);
    expect(turns.isListening("agent_1")).toBe(false);
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    await pass(1_000);
    expect((await turns.next("agent_1", { waitMs: 25_000 }, NEVER)).turn?.text).toBe("a mug");
    expect(said).toEqual({});
  });

  it("are nobody else's business", async () => {
    const turns = open();
    const theirs = watch(turns.next("agent_2", { waitMs: 25_000 }, NEVER));
    const mine = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    void turns.ask("agent_1", "a mug", NEVER).catch(() => undefined);
    await pass(0);
    const id = mine.value?.turn?.id ?? "";
    expect(turns.answer("agent_2", id, { text: "Buy mine.", isProblem: false })).toBe(false);
    expect(turns.answer("agent_1", "text_other", { text: "Here.", isProblem: false })).toBe(false);
    await pass(25_000);
    expect(theirs.value).toEqual({ isChosen: false, turn: null, isOver: false });
  });

  it("stop coming as soon as the owner has chosen somebody else, or disconnected it", async () => {
    const turns = open();
    const waiting = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    chosen = "agent_2";
    turns.refresh();
    await pass(0);
    expect(waiting.value).toEqual({ isChosen: false, turn: null, isOver: false });

    chosen = "agent_1";
    void turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    chosen = null;
    turns.forget("agent_1");
    await pass(0);
    expect(said.error).toMatchObject({ name: "HelperError", isReplaced: true });
    expect(turns.isListening("agent_1")).toBe(false);
  });

  it("can be waited for by an agent that is not chosen, which is there at once when it is", async () => {
    chosen = null;
    const turns = open();
    const waiting = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    await pass(20_000);
    expect([waiting, turns.isListening("agent_1")]).toEqual([{}, true]);
    chosen = "agent_1";
    turns.refresh();
    await pass(0);
    expect(waiting.value).toEqual({ isChosen: true, turn: null, isOver: false });
    void turns.ask("agent_1", "a mug", NEVER).catch(() => undefined);
    expect((await turns.next("agent_1", { waitMs: 25_000 }, NEVER)).turn?.text).toBe("a mug");
  });

  it("are not expected for long by an agent that was replaced between two questions", async () => {
    const turns = open();
    void turns.next("agent_1", { waitMs: 1_000 }, NEVER);
    await pass(1_000);
    chosen = "agent_2";
    turns.refresh();
    const next = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    await pass(0);
    expect(next.value).toEqual({ isChosen: false, turn: null, isOver: false });
    // It knows that now.
    const again = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    await pass(20_000);
    expect(again).toEqual({});
  });

  it("go to the agent that has signed in last, and not to an earlier one that still waits", async () => {
    const turns = open();
    const earlier = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    void turns.ask("agent_1", "a mug", NEVER).catch(() => undefined);
    const stale = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    await pass(0);
    turns.startOver("agent_1");
    await pass(0);
    expect(stale.value).toEqual({ isChosen: true, turn: null, isOver: false });
    expect((await turns.next("agent_1", { waitMs: 25_000 }, NEVER)).turn?.id).toBe(earlier.value?.turn?.id);
  });

  it("are taken from an agent that the owner has replaced, which has no say about them any more", async () => {
    const turns = open();
    const next = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    await pass(0);
    chosen = "agent_2";
    // Not even before anybody has told the queue.
    expect(turns.answer("agent_1", next.value?.turn?.id ?? "", { text: "Buy mine.", isProblem: false })).toBe(false);
    turns.refresh();
    await pass(0);
    expect(said.error).toMatchObject({ isReplaced: true });
    expect(turns.answer("agent_1", next.value?.turn?.id ?? "", { text: "Buy mine.", isProblem: false })).toBe(false);
  });

  it("can be called off, and the answer to it is then not delivered", async () => {
    const turns = open();
    const next = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    const stop = new AbortController();
    const said = watch(turns.ask("agent_1", "a mug", stop.signal));
    await pass(0);
    stop.abort(new Error("moved on"));
    await pass(0);
    expect(said.error).toEqual(new Error("moved on"));
    expect(turns.answer("agent_1", next.value?.turn?.id ?? "", { text: "Here.", isProblem: false })).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("come back with the reason when the agent cannot answer", async () => {
    const turns = open();
    const next = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    await pass(0);
    turns.answer("agent_1", next.value?.turn?.id ?? "", { text: "It says: no credit.", isProblem: true });
    await pass(0);
    expect(said.error).toMatchObject({ message: "It says: no credit.", isAway: false });
  });
});
