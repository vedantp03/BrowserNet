import { HelperError } from "@browsernet/texting";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTextTurns } from "../src/text-turns.ts";
import { WakeError } from "../src/wakers.ts";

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
    expect(first.value).toEqual({ isChosen: true, turn: null, isOver: false, isTaken: false });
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

  it("are not worked on by two windows of the same agent, also when one of them hangs up", async () => {
    const turns = open();
    const second = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    // The connection of an earlier one may be gone without anybody knowing, so the latest gets it.
    const first = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    void turns.ask("agent_1", "a mug", NEVER).catch(() => undefined);
    await pass(0);
    expect(first.value?.turn?.text).toBe("a mug");
    expect(second).toEqual({});
    await pass(25_000);
    expect(second.value).toEqual({ isChosen: true, turn: null, isOver: false, isTaken: false });

    const third = new AbortController();
    void turns.next("agent_1", { waitMs: 25_000 }, third.signal).catch(() => undefined);
    third.abort();
    const fourth = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    await pass(25_000);
    expect(fourth.value?.turn).toBeNull();
    // The one that has it is still heard.
    expect(turns.answer("agent_1", first.value?.turn?.id ?? "", { text: "Here.", isProblem: false })).toBe(true);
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
      expect(again.value).toEqual({ isChosen: true, turn: null, isOver: false, isTaken: false });
    });

    it("end where it works as soon as the owner has moved on, and it can take the next one", async () => {
      const { turns, stop, id } = await taken();
      const waiting = watch(turns.next("agent_1", { waitMs, workingOn: id }, NEVER));
      stop.abort(new Error("moved on"));
      await pass(0);
      expect(waiting.value).toEqual({ isChosen: true, turn: null, isOver: true, isTaken: false });
      // It may only ask after that.
      expect(await turns.next("agent_1", { waitMs, workingOn: id }, NEVER)).toEqual({ isChosen: true, turn: null, isOver: true, isTaken: false });
      void turns.ask("agent_1", "a kettle", NEVER).catch(() => undefined);
      expect(await turns.next("agent_1", { waitMs, workingOn: id }, NEVER)).toMatchObject({ turn: { text: "a kettle" }, isOver: true });
    });

    it("end where it works when the owner has chosen somebody else", async () => {
      const { turns, id } = await taken();
      const waiting = watch(turns.next("agent_1", { waitMs, workingOn: id }, NEVER));
      chosen = "agent_2";
      turns.refresh();
      await pass(0);
      expect(waiting.value).toEqual({ isChosen: false, turn: null, isOver: true, isTaken: false });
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

  it("come again when an agent that does not say what it works on asks and asks, and has done nothing else for a while", async () => {
    const turns = open();
    const lost = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    await pass(0);
    const id = lost.value?.turn?.id ?? "";
    let [again, waited] = [lost, 0];
    for (; waited < 100_000 && (waited === 0 || again.value?.turn === null); waited += 25_000) {
      again = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
      await pass(25_000);
    }
    expect([again.value?.turn?.id, waited]).toEqual([id, 100_000]);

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
    expect(theirs.value).toEqual({ isChosen: false, turn: null, isOver: false, isTaken: false });
  });

  it("stop coming as soon as the owner has chosen somebody else, or disconnected it", async () => {
    const turns = open();
    const waiting = watch(turns.next("agent_1", { waitMs: 25_000 }, NEVER));
    chosen = "agent_2";
    turns.refresh();
    await pass(0);
    expect(waiting.value).toEqual({ isChosen: false, turn: null, isOver: false, isTaken: false });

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
    expect(waiting.value).toEqual({ isChosen: true, turn: null, isOver: false, isTaken: false });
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
    expect(next.value).toEqual({ isChosen: false, turn: null, isOver: false, isTaken: false });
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
    expect(stale.value).toEqual({ isChosen: true, turn: null, isOver: false, isTaken: false });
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

  it("come with what was said before for an agent that was gone for a while, because it may be another session", async () => {
    const turns = open();
    const ask = (text: string): void => void turns.ask("agent_1", text, NEVER, undefined, "Before: a mug").catch(() => undefined);
    const next = turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    ask("in blue");
    const { turn } = await next;
    expect(turn?.text).toBe("Before: a mug\nin blue");
    // An AI can think for more than a minute, and is still the same one after that.
    await pass(70_000);
    turns.heard("agent_1");
    expect(turns.answer("agent_1", turn?.id ?? "", { text: "Here.", isProblem: false })).toBe(true);
    const second = turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    ask("bigger");
    const bigger = (await second).turn;
    expect(bigger?.text).toBe("bigger");
    turns.answer("agent_1", bigger?.id ?? "", { text: "Here.", isProblem: false });
    await pass(61_000);
    const third = turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    ask("in red");
    expect((await third).turn?.text).toBe("Before: a mug\nin red");
  });

  it("come with what was said before for one that has hung up, because it may have been started again", async () => {
    const turns = open();
    const ask = (text: string): void => void turns.ask("agent_1", text, NEVER, undefined, "Before: a mug").catch(() => undefined);
    const first = turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    ask("in blue");
    turns.answer("agent_1", (await first).turn?.id ?? "", { text: "Here.", isProblem: false });
    const stopped = new AbortController();
    const second = turns.next("agent_1", { waitMs: 25_000 }, stopped.signal);
    stopped.abort(new Error("gone"));
    await expect(second).rejects.toThrow("gone");
    await pass(30_000);
    const third = turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    ask("bigger");
    expect((await third).turn?.text).toBe("Before: a mug\nbigger");
  });

  it("come with what was said before each time that the same one has to be handed out", async () => {
    const turns = open();
    const first = turns.next("agent_1", { waitMs: 25_000, workingOn: null }, NEVER);
    void turns.ask("agent_1", "in blue", NEVER, undefined, "Before: a mug").catch(() => undefined);
    await first;
    expect((await turns.next("agent_1", { waitMs: 25_000, workingOn: null }, NEVER)).turn?.text).toBe("Before: a mug\nin blue");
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

describe("an agent that can be woken", () => {
  function sleeper(wake: (agentId: string, textId: string, signal: AbortSignal) => Promise<void> = async () => undefined) {
    const woken = vi.fn(wake);
    const turns = createTextTurns({ isChosen: (id) => id === chosen, instructions: "", answerMs: 240_000, waker: { canWake: () => true, wake: woken } });
    vi.setSystemTime(Date.now() + 3_600_000);
    return { turns, woken };
  }

  it("is woken at once when it is not there, and gets the text when it comes", async () => {
    let start = (): void => undefined;
    const { turns, woken } = sleeper(() => new Promise((resolve) => (start = resolve)));
    const onWoken = vi.fn();
    const said = watch(turns.ask("agent_1", "a mug", NEVER, onWoken));
    expect(woken).toHaveBeenCalledExactlyOnceWith("agent_1", expect.stringMatching(/^text_/), NEVER);
    // The owner is only told once its app has agreed to start it.
    expect(onWoken).not.toHaveBeenCalled();
    start();
    await pass(0);
    expect(onWoken).toHaveBeenCalledTimes(1);
    await pass(100_000);
    const { turn } = await turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    expect(turn).toMatchObject({ text: "a mug", expiresAt: new Date(Date.now() - 100_000 + 390_000).toISOString() });
    turns.answer("agent_1", turn?.id ?? "", { text: "Here.", isProblem: false });
    await pass(0);
    expect([said.value, woken.mock.calls.length]).toEqual(["Here.", 1]);
  });

  it("hears what was said before with the first text after it was started, because it then remembers nothing", async () => {
    const { turns } = sleeper();
    void turns.ask("agent_1", "in blue", NEVER, undefined, "Before: a mug under $20").catch(() => undefined);
    const { turn } = await turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    expect(turn?.text).toBe("Before: a mug under $20\nin blue");
    turns.answer("agent_1", turn?.id ?? "", { text: "Here.", isProblem: false });
    const waiting = turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    void turns.ask("agent_1", "bigger", NEVER, undefined, "Before: a mug under $20").catch(() => undefined);
    expect((await waiting).turn?.text).toBe("bigger");
  });

  it("also hears it when the text that it was started for is over by the time it comes", async () => {
    const { turns } = sleeper();
    const over = new AbortController();
    void turns.ask("agent_1", "a mug", over.signal).catch(() => undefined);
    await pass(30_000);
    over.abort(new Error("done"));
    await pass(1_000);
    const waiting = turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    await pass(5_000);
    void turns.ask("agent_1", "in blue", NEVER, undefined, "Before: a mug").catch(() => undefined);
    expect((await waiting).turn?.text).toBe("Before: a mug\nin blue");
  });

  it("is not woken while it listens, or when it comes back by itself a moment later", async () => {
    const { turns, woken } = sleeper();
    const waiting = turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    void turns.ask("agent_1", "a mug", NEVER).catch(() => undefined);
    const { turn } = await waiting;
    turns.answer("agent_1", turn?.id ?? "", { text: "Here.", isProblem: false });
    await pass(3_000);
    void turns.ask("agent_1", "in blue", NEVER).catch(() => undefined);
    await pass(5_000);
    expect((await turns.next("agent_1", { waitMs: 25_000 }, NEVER)).turn?.text).toBe("in blue");
    expect(woken).not.toHaveBeenCalled();
  });

  it("is woken after a moment when it was just here and does not come back", async () => {
    const { turns, woken } = sleeper();
    await Promise.all([turns.next("agent_1", { waitMs: 1_000 }, NEVER), pass(1_000)]);
    const onWoken = vi.fn();
    void turns.ask("agent_1", "a mug", NEVER, onWoken).catch(() => undefined);
    await pass(9_000);
    expect(woken).not.toHaveBeenCalled();
    await pass(2_000);
    expect([woken.mock.calls.length, onWoken.mock.calls.length]).toEqual([1, 1]);
  });

  it("still gets the text when it comes back by itself after its app has refused to start it", async () => {
    const { turns } = sleeper(() => Promise.reject(new WakeError("limit")));
    await Promise.all([turns.next("agent_1", { waitMs: 1_000 }, NEVER), pass(1_000)]);
    const onWoken = vi.fn();
    const said = watch(turns.ask("agent_1", "a mug", NEVER, onWoken));
    await pass(12_000);
    expect(said).toEqual({});
    expect((await turns.next("agent_1", { waitMs: 25_000 }, NEVER)).turn?.text).toBe("a mug");
    expect(onWoken).not.toHaveBeenCalled();

    // When it does not, the owner hears why.
    const { turns: others } = sleeper(() => Promise.reject(new WakeError("limit")));
    await Promise.all([others.next("agent_1", { waitMs: 1_000 }, NEVER), pass(1_000)]);
    const nobody = watch(others.ask("agent_1", "a mug", NEVER));
    await pass(23_000);
    expect(nobody.error).toMatchObject({ trouble: "limit", isAway: true });
  });

  it("does not get one text twice when its app has started it twice, whatever the second one says", async () => {
    const { turns } = sleeper();
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    const first = await turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    // Some apps send null for whatever the agent has left out.
    for (const wait of [{ waitMs: 25_000 }, { waitMs: 25_000, workingOn: null }]) {
      const second = watch(turns.next("agent_1", wait, NEVER));
      await pass(12_000);
      turns.heard("agent_1");
      await pass(13_000);
      expect(second.value).toEqual({ isChosen: true, turn: null, isOver: false, isTaken: true });
    }
    turns.answer("agent_1", first.turn?.id ?? "", { text: "Here.", isProblem: false });
    await pass(0);
    expect(said.value).toBe("Here.");
    const idle = watch(turns.next("agent_1", { waitMs: 1_000 }, NEVER));
    await pass(1_000);
    expect(idle.value).toMatchObject({ turn: null, isTaken: false });
  });

  it("is not woken a second time for a text that replaces the first while it still starts", async () => {
    const { turns, woken } = sleeper();
    const replaced = new AbortController();
    const first = watch(turns.ask("agent_1", "a mug", replaced.signal));
    await pass(20_000);
    replaced.abort(new Error("The owner texted again"));
    void turns.ask("agent_1", "a blue mug", NEVER).catch(() => undefined);
    await pass(60_000);
    expect((await turns.next("agent_1", { waitMs: 25_000 }, NEVER)).turn?.text).toBe("a blue mug");
    expect([woken.mock.calls.length, String(first.error)]).toEqual([1, "Error: The owner texted again"]);
  });

  it("is given up when it cannot be woken, or never comes, and is only tried again after a while or when something has changed", async () => {
    let problem: Error | null = new WakeError("refused");
    const { turns, woken } = sleeper(() => (problem === null ? Promise.resolve() : Promise.reject(problem)));
    await expect(turns.ask("agent_1", "a mug", NEVER)).rejects.toMatchObject({ trouble: "refused", isAway: true });
    expect(turns.trouble("agent_1")).toBe("refused");
    // Nobody waits in vain with every text.
    problem = null;
    await expect(turns.ask("agent_1", "hello?", NEVER)).rejects.toMatchObject({ trouble: "refused" });
    expect(woken).toHaveBeenCalledTimes(1);
    // The owner has set it up again.
    turns.tryAgain("agent_1");
    expect(turns.trouble("agent_1")).toBeNull();
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    await pass(149_000);
    expect(said.error).toBeUndefined();
    await pass(2_000);
    expect(said.error).toMatchObject({ isAway: true, message: expect.stringContaining("has not come for your text") });
    expect(turns.trouble("agent_1")).toBe("silent");
    await pass(9 * 60_000);
    await expect(turns.ask("agent_1", "a mug", NEVER)).rejects.toMatchObject({ trouble: "silent" });
    await pass(61_000);
    void turns.ask("agent_1", "a mug", NEVER).catch(() => undefined);
    expect(woken).toHaveBeenCalledTimes(3);
    // It has come, so all is well again.
    expect((await turns.next("agent_1", { waitMs: 25_000 }, NEVER)).turn?.text).toBe("a mug");
    expect(turns.trouble("agent_1")).toBeNull();
  });

  it("does not keep its owner waiting for its return right after BrowserNet has started, when its app refuses", async () => {
    const wake = vi.fn(() => Promise.reject(new WakeError("limit")));
    const turns = createTextTurns({ isChosen: (id) => id === chosen, instructions: "", answerMs: 240_000, waker: { canWake: () => true, wake } });
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    await pass(0);
    expect(said.error).toMatchObject({ trouble: "limit" });
  });

  it("is woken when it hung up a moment after its last answer", async () => {
    const { turns, woken } = sleeper();
    const waiting = turns.next("agent_1", { waitMs: 25_000 }, NEVER);
    void turns.ask("agent_1", "a mug", NEVER);
    turns.heard("agent_1");
    turns.answer("agent_1", (await waiting).turn?.id ?? "", { text: "Here.", isProblem: false });
    await pass(1_000);
    const session = new AbortController();
    void turns.next("agent_1", { waitMs: 25_000 }, session.signal).catch(() => undefined);
    await pass(2_000);
    session.abort();
    await pass(3_000);
    const said = watch(turns.ask("agent_1", "in blue", NEVER));
    await pass(60_000);
    expect([woken.mock.calls.length, said.error]).toEqual([1, undefined]);
  });

  it("does not keep its owner waiting without end while another session of it is busy", async () => {
    const { turns } = sleeper();
    const said = watch(turns.ask("agent_1", "a mug", NEVER));
    for (let i = 0; i < 20 && said.error === undefined; i += 1) {
      turns.heard("agent_1");
      await pass(15_000);
    }
    expect(said.error).toMatchObject({ isAway: true });
    expect(turns.trouble("agent_1")).toBe("silent");
  });

  it("is started once for two texts, and the owner hears about the second one too that it waits for that", async () => {
    const { turns, woken } = sleeper();
    const stop = new AbortController();
    void turns.ask("agent_1", "a mug", stop.signal).catch(() => undefined);
    await pass(0);
    stop.abort(new Error("The owner texted DONE"));
    const onWoken = vi.fn();
    void turns.ask("agent_1", "a teapot", NEVER, onWoken).catch(() => undefined);
    await pass(2_000);
    expect([woken.mock.calls.length, onWoken.mock.calls.length]).toEqual([1, 1]);
  });

  it("is not blamed for a start that the owner has called off", async () => {
    const { turns, woken } = sleeper((_agent, _text, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
    const stop = new AbortController();
    const said = watch(turns.ask("agent_1", "a mug", stop.signal));
    stop.abort(new Error("The owner texted DONE"));
    await pass(0);
    expect([String(said.error), turns.trouble("agent_1")]).toEqual(["Error: The owner texted DONE", null]);
    void turns.ask("agent_1", "a kettle", NEVER).catch(() => undefined);
    expect(woken).toHaveBeenCalledTimes(2);
  });
});
