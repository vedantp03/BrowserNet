import { randomUUID } from "node:crypto";
import type { TextTurn, TextTurns, TextWaitResult } from "@browsernet/contracts";
import { HelperError } from "@browsernet/texting";

/** An agent that asks again and again is still there for this long after its last question. */
const LISTENING_MS = 60_000;
/** Nothing heard for this long, and somebody else has to answer the text that it has not even picked up. */
const PICK_UP_MS = 20_000;
/** Whoever hangs up has stopped, or has lost the connection for a moment. */
const BLINK_MS = 10_000;
/** Nothing heard for this long from one that says all along that it works on the text. Its connection may only be gone for a moment. */
const BREAK_MS = 45_000;
/** The same for one that does not say so. An AI can think for a while without calling a tool. */
const SILENCE_MS = 90_000;
/** After BrowserNet has started anew, an agent that listened before may need this long to come back. */
const RETURN_MS = 60_000;
/** An agent may answer and wait for the next text at the same moment, and the answer may arrive second. */
const LOST_MS = 2_000;
const CHECK_MS = 1_000;

const isAway = { isAway: true };
const NOT_THERE = "It cannot be reached right now. BrowserNet's Texts page says how to start it.";
const WENT_AWAY = "It went away in the middle of it. BrowserNet's Texts page says how to start it again.";
export const isReplaced = (): HelperError => new HelperError("The owner wants somebody else to answer.", { isReplaced: true });

interface Open {
  agentId: string;
  turn: TextTurn;
  /** Null while nobody has it. `after` is the last wait that had begun by then. */
  taken: { after: number; isShared: boolean } | null;
  /** When the agent was last known to have it. */
  seenAt: number;
  /** Whether that agent says what it works on. */
  isTelling: boolean;
  /** Until when it has to be picked up. */
  pickUpBy: number;
  settle(outcome: { text: string } | { error: unknown }): void;
}

interface Waiter {
  number: number;
  agentId: string;
  workingOn: string | null | undefined;
  since: number;
  finish(turn: TextTurn | null): void;
}

export interface OpenTextTurns extends TextTurns {
  /** Has this agent answer. Rejects with a `HelperError` when it is not there, or says that it cannot. */
  ask(agentId: string, text: string, signal: AbortSignal): Promise<string>;
  isListening(agentId: string): boolean;
  /** The owner has chosen somebody else. Whoever waits learns whether it is them now, and what the one before still works on is over. */
  refresh(): void;
  /** The owner has disconnected this agent. */
  forget(agentId: string): void;
  /** This agent has signed in anew, and whoever waited as that agent before is not the one any more. */
  startOver(agentId: string): void;
}

export interface TextTurnsOptions {
  /** Whether the owner wants this agent to answer. */
  isChosen: (agentId: string) => boolean;
  instructions: string;
  /** How long the owner waits for an answer. */
  answerMs: number;
  clock?: () => number;
}

/**
 * Passes the owner's texts to an agent that comes for them, because nothing can be started on a computer
 * that is not this one. There is one text at a time, and only the agent that the owner has chosen gets it.
 */
export function createTextTurns({ isChosen, instructions, answerMs, clock = Date.now }: TextTurnsOptions): OpenTextTurns {
  let open: Open | null = null;
  /** So that an agent that did not hear whether its answer arrived can send it again. */
  let answered: { agentId: string; id: string; text: string; isProblem: boolean } | null = null;
  const startedAt = clock();
  let count = 0;
  const waiters = new Set<Waiter>();
  const heardAt = new Map<string, number>();
  /** Minus infinity for one that has hung up. */
  const waitedAt = new Map<string, number>();
  const leftAt = new Map<string, number>();
  /** Whether each agent believes that it is the chosen one. That can change while it is between two questions. */
  const believes = new Map<string, boolean>();

  /** The latest first, because the connection of an earlier one may be gone without anybody knowing. */
  const waitersOf = (agentId: string): Waiter[] => [...waiters].filter((waiter) => waiter.agentId === agentId).toReversed();
  const isWaiting = (agentId: string): boolean => waitersOf(agentId).length > 0;
  const since = (times: Map<string, number>, agentId: string): number => clock() - (times.get(agentId) ?? -Infinity);
  const isOpenFor = (agentId: string, turnId: string): boolean => open !== null && open.agentId === agentId && open.turn.id === turnId && isChosen(agentId);

  function give(current: Open, waiter: Waiter): void {
    current.taken = { after: count, isShared: waitersOf(current.agentId).length > 1 };
    current.seenAt = clock();
    current.isTelling = waiter.workingOn !== undefined;
    waiter.finish(current.turn);
  }

  function hand(): void {
    if (open === null || !isChosen(open.agentId)) return;
    const { turn, taken } = open;
    const theirs = waitersOf(open.agentId);
    if (theirs.some(({ workingOn }) => workingOn === turn.id)) {
      open.taken ??= { after: count, isShared: false };
      open.seenAt = clock();
      open.isTelling = true;
      return;
    }
    const waiter = theirs.find(({ number, workingOn, since: at }) => {
      if (taken === null) return true;
      if (number <= taken.after) return false;
      // One that does not say may be a second window of the agent that has it.
      return workingOn !== undefined || (!taken.isShared && clock() - at >= LOST_MS);
    });
    if (waiter !== undefined) give(open, waiter);
  }

  const isMistaken = (agentId: string): boolean => believes.get(agentId) !== isChosen(agentId);

  /** Somebody has to pick it up anew. */
  function release(current: Open): void {
    current.taken = null;
    current.pickUpBy = clock() + PICK_UP_MS;
  }

  /** Whoever works on it learns that at once, and can stop. */
  function callOff(current: Open, error: unknown): void {
    current.settle({ error });
    for (const waiter of [...waiters]) if (waiter.workingOn === current.turn.id) waiter.finish(null);
  }

  function check(current: Open): void {
    hand();
    const { agentId, taken } = current;
    const quiet = since(heardAt, agentId);
    if (taken === null) {
      // It may be busy with something else of its own, unless that was before it hung up.
      const isBusy = quiet < Math.min(PICK_UP_MS, since(leftAt, agentId));
      if (!isWaiting(agentId) && clock() >= current.pickUpBy && !isBusy) callOff(current, new HelperError(NOT_THERE, isAway));
      return;
    }
    if (Math.min(quiet, clock() - current.seenAt) < (current.isTelling ? BREAK_MS : SILENCE_MS)) return;
    // Another window of it is there, and has not had the text yet.
    const [other] = waitersOf(agentId);
    if (other === undefined) callOff(current, new HelperError(WENT_AWAY, isAway));
    else give(current, other);
  }

  /** Null for an agent that is not there and is not expected either. */
  function pickUpBy(agentId: string): number | null {
    const now = clock();
    if (isWaiting(agentId) || since(waitedAt, agentId) < LISTENING_MS) return now + PICK_UP_MS;
    if (since(leftAt, agentId) < BLINK_MS) return now - since(leftAt, agentId) + BLINK_MS;
    if (!waitedAt.has(agentId) && now - startedAt < RETURN_MS) return Math.max(now + PICK_UP_MS, startedAt + RETURN_MS);
    return null;
  }

  return {
    heard: (agentId) => void heardAt.set(agentId, clock()),

    isListening: (agentId) => isWaiting(agentId) || since(waitedAt, agentId) < LISTENING_MS || (open !== null && open.agentId === agentId && open.taken !== null),

    ask(agentId, text, signal) {
      return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const until = pickUpBy(agentId);
        if (until === null) throw new HelperError(NOT_THERE, isAway);
        const now = clock();
        const turn: TextTurn = { id: `text_${randomUUID()}`, text, instructions, expiresAt: new Date(now + answerMs).toISOString() };
        const onAbort = (): void => callOff(mine, signal.reason);
        const mine: Open = {
          agentId,
          turn,
          taken: null,
          seenAt: now,
          isTelling: false,
          pickUpBy: until,
          settle(outcome) {
            clearInterval(watch);
            signal.removeEventListener("abort", onAbort);
            if (open === mine) open = null;
            if ("error" in outcome) reject(outcome.error);
            else resolve(outcome.text);
          },
        };
        const watch = setInterval(() => check(mine), CHECK_MS);
        signal.addEventListener("abort", onAbort, { once: true });
        open = mine;
        hand();
      });
    },

    next(agentId, { waitMs, workingOn }, signal) {
      if (signal.aborted) return Promise.reject(signal.reason);
      return new Promise((resolve, reject) => {
        const leave = (): void => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          waiters.delete(waiter);
        };
        const isOver = (): boolean => typeof workingOn === "string" && !isOpenFor(agentId, workingOn);
        const waiter: Waiter = {
          number: (count += 1),
          agentId,
          workingOn,
          since: clock(),
          finish(turn) {
            leave();
            waitedAt.set(agentId, clock());
            believes.set(agentId, isChosen(agentId));
            const result: TextWaitResult = { isChosen: turn !== null || isChosen(agentId), turn, isOver: isOver() };
            resolve(result);
          },
        };
        const onAbort = (): void => {
          leave();
          if (!isWaiting(agentId)) {
            // It hung up, so it is gone, or its connection is. Either way it may come back for the text.
            waitedAt.set(agentId, -Infinity);
            leftAt.set(agentId, clock());
            if (open !== null && open.agentId === agentId && open.taken !== null && open.turn.id !== workingOn) release(open);
          }
          reject(signal.reason);
        };
        const timer = setTimeout(() => waiter.finish(null), waitMs);
        signal.addEventListener("abort", onAbort, { once: true });
        waiters.add(waiter);
        if (!believes.has(agentId)) believes.set(agentId, isChosen(agentId));
        hand();
        if (waiters.has(waiter) && (isOver() || isMistaken(agentId))) waiter.finish(null);
      });
    },

    answer(agentId, id, { text, isProblem }) {
      if (open === null || !isOpenFor(agentId, id)) return answered !== null && answered.agentId === agentId && answered.id === id && answered.text === text && answered.isProblem === isProblem && isChosen(agentId);
      answered = { agentId, id, text, isProblem };
      open.settle(isProblem ? { error: new HelperError(text, { isTheirs: true }) } : { text });
      return true;
    },

    refresh() {
      if (open !== null && !isChosen(open.agentId)) callOff(open, isReplaced());
      for (const waiter of [...waiters]) if (isMistaken(waiter.agentId)) waiter.finish(null);
    },

    forget(agentId) {
      if (open?.agentId === agentId) callOff(open, isReplaced());
      for (const waiter of waitersOf(agentId)) waiter.finish(null);
      for (const known of [waitedAt, leftAt, heardAt, believes]) known.delete(agentId);
    },

    startOver(agentId) {
      if (open?.agentId === agentId) release(open);
      for (const waiter of waitersOf(agentId)) waiter.finish(null);
    },
  };
}
