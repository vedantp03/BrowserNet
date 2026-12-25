import { randomUUID } from "node:crypto";
import type { TextTurn, TextTurns, TextWaitResult, WakeTrouble } from "@browsernet/contracts";
import { HelperError } from "@browsernet/texting";
import { WakeError, type Wakers } from "./wakers.ts";

/** An agent that asks again and again is still there for this long after its last question. One that comes later may have begun anew. */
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
/** An app starts an agent that it was asked to wake, and that takes a while. */
export const WAKE_MS = 150_000;
/** One that was just here may only be between two questions, and need not be woken. */
const STILL_HERE_MS = 10_000;
/** After an agent could not be woken, nobody tries for this long, or the owner would wait in vain with every text. */
const REST_MS = 10 * 60_000;
/** One that is heard of may be busy with something else, or it is another session that never looks for texts. */
const BUSY_MS = 90_000;
const CHECK_MS = 1_000;

const isAway = { isAway: true };
const NOT_THERE = "It cannot be reached right now. BrowserNet's Texts page says how to start it.";
const WENT_AWAY = "It went away in the middle of it. BrowserNet's Texts page says how to start it again.";
export const isReplaced = (): HelperError => new HelperError("The owner wants somebody else to answer.", { isReplaced: true });

interface Open {
  agentId: string;
  turn: TextTurn;
  /** Whether somebody has it. */
  isTaken: boolean;
  /** When the agent was last known to have it. */
  seenAt: number;
  /** Whether that agent says what it works on. */
  isTelling: boolean;
  /** Until when it has to be picked up. */
  pickUpBy: number;
  /** When to wake the agent, if it has not come by then. Null when it cannot be woken, or already was. */
  wakeAt: number | null;
  /** Whether it was woken for this one, or for the one before and has not come yet. */
  isWoken: boolean;
  /** What was said before, for one that may not remember it. */
  earlier: string;
  /** Whether whoever has it may not remember anything. */
  isNew: boolean;
  signal: AbortSignal;
  onWoken(): void;
  settle(outcome: { text: string } | { error: unknown }): void;
}

interface Waiter {
  agentId: string;
  workingOn: string | null | undefined;
  finish(turn: TextTurn | null): void;
}

export interface OpenTextTurns extends TextTurns {
  /** Has this agent answer. Rejects with a `HelperError` when it is not there, or says that it cannot. `onWoken` is called once its app starts it for this. One that may have begun anew since its last text gets `earlier` in front of this one. */
  ask(agentId: string, text: string, signal: AbortSignal, onWoken?: () => void, earlier?: string): Promise<string>;
  isListening(agentId: string): boolean;
  /** The owner has chosen somebody else. Whoever waits learns whether it is them now, and what the one before still works on is over. */
  refresh(): void;
  /** What went wrong when this agent was last to be woken. Null once it has come. */
  trouble(agentId: string): WakeTrouble | null;
  /** There is reason to believe that it can be woken now. */
  tryAgain(agentId: string): void;
  /** The owner has disconnected this agent. */
  forget(agentId: string): void;
  /** This agent has signed in anew, and whoever waited as that agent before is not the one any more. */
  startOver(agentId: string): void;
}

export interface TextTurnsOptions {
  /** Whether the owner wants this agent to answer. */
  isChosen: (agentId: string) => boolean;
  instructions: string;
  /** How long the owner waits for an answer. One that can be woken gets `WAKE_MS` more. */
  answerMs: number;
  /** For agents that somebody else can start. */
  waker?: Pick<Wakers, "canWake" | "wake">;
  clock?: () => number;
}

/**
 * Passes the owner's texts to an agent that comes for them, because nothing can be started on a computer
 * that is not this one. There is one text at a time, and only the agent that the owner has chosen gets it.
 */
export function createTextTurns({ isChosen, instructions, answerMs, waker = { canWake: () => false, wake: async () => undefined }, clock = Date.now }: TextTurnsOptions): OpenTextTurns {
  let open: Open | null = null;
  /** So that an agent that did not hear whether its answer arrived can send it again. */
  let answered: { agentId: string; id: string; text: string; isProblem: boolean } | null = null;
  const startedAt = clock();
  const waiters = new Set<Waiter>();
  const heardAt = new Map<string, number>();
  /** Minus infinity for one that has hung up. */
  const waitedAt = new Map<string, number>();
  const leftAt = new Map<string, number>();
  /** When it last came for a text, whether or not there was one. */
  const cameAt = new Map<string, number>();
  const wokenAt = new Map<string, number>();
  const failures = new Map<string, { at: number; error: WakeError }>();
  /** Those that may have begun anew since they last had a text. */
  const newOnes = new Set<string>();
  /** Whether each agent believes that it is the chosen one. That can change while it is between two questions. */
  const believes = new Map<string, boolean>();

  /** The latest first, because the connection of an earlier one may be gone without anybody knowing. */
  const waitersOf = (agentId: string): Waiter[] => [...waiters].filter((waiter) => waiter.agentId === agentId).toReversed();
  const isWaiting = (agentId: string): boolean => waitersOf(agentId).length > 0;
  const since = (times: Map<string, number>, agentId: string): number => clock() - (times.get(agentId) ?? -Infinity);
  const isOpenFor = (agentId: string, turnId: string): boolean => open !== null && open.agentId === agentId && open.turn.id === turnId && isChosen(agentId);

  function give(current: Open, waiter: Waiter): void {
    current.isTaken = true;
    current.seenAt = clock();
    current.isTelling = waiter.workingOn !== undefined;
    // Kept, because the same text can be handed out again.
    current.isNew ||= newOnes.delete(current.agentId);
    const { turn, isNew, earlier } = current;
    waiter.finish(isNew && earlier !== "" ? { ...turn, text: `${earlier}\n${turn.text}` } : turn);
  }

  function hand(): void {
    if (open === null || !isChosen(open.agentId)) return;
    const { turn, isTaken } = open;
    const theirs = waitersOf(open.agentId);
    if (theirs.some(({ workingOn }) => workingOn === turn.id)) {
      open.isTaken = true;
      open.seenAt = clock();
      open.isTelling = true;
      return;
    }
    // One that does not say what it works on may be a second window of the agent that has the text.
    const waiter = theirs.find(({ workingOn }) => !isTaken || workingOn !== undefined);
    if (waiter !== undefined) give(open, waiter);
  }

  const isMistaken = (agentId: string): boolean => believes.get(agentId) !== isChosen(agentId);

  /** Somebody has to pick it up anew. */
  function release(current: Open): void {
    current.isTaken = false;
    current.pickUpBy = clock() + PICK_UP_MS;
    if (waker.canWake(current.agentId)) current.wakeAt = clock() + STILL_HERE_MS;
  }

  /** Since it was woken, it has had no time to come yet. */
  const isWaking = (agentId: string): boolean => since(wokenAt, agentId) < WAKE_MS && since(cameAt, agentId) > since(wokenAt, agentId);

  function wake(current: Open): void {
    const { agentId, turn, signal, pickUpBy: expectedBy } = current;
    const startsAt = clock();
    current.wakeAt = null;
    current.isWoken = true;
    wokenAt.set(agentId, startsAt);
    newOnes.add(agentId);
    current.pickUpBy = clock() + WAKE_MS;
    waker.wake(agentId, turn.id, signal).then(
      () => {
        if (open === current && !current.isTaken) current.onWoken();
      },
      (error: unknown) => {
        wokenAt.delete(agentId);
        if (signal.aborted || since(cameAt, agentId) <= clock() - startsAt) return;
        failures.set(agentId, { at: clock(), error: error instanceof WakeError ? error : new WakeError("failed") });
        if (open !== current || current.isTaken) return;
        // One that was here a moment ago may still come by itself.
        Object.assign(current, { isWoken: false, pickUpBy: expectedBy });
        check(current);
      },
    );
  }

  /** Whoever works on it learns that at once, and can stop. */
  function callOff(current: Open, error: unknown): void {
    current.settle({ error });
    for (const waiter of [...waiters]) if (waiter.workingOn === current.turn.id) waiter.finish(null);
  }

  function check(current: Open): void {
    hand();
    const { agentId } = current;
    const quiet = since(heardAt, agentId);
    if (!current.isTaken) {
      if (current.wakeAt !== null && clock() >= current.wakeAt && !isWaiting(agentId)) return wake(current);
      // It may be busy with something else of its own, unless that was before it hung up.
      const isBusy = quiet < Math.min(PICK_UP_MS, since(leftAt, agentId)) && clock() < current.pickUpBy + BUSY_MS;
      if (isWaiting(agentId) || current.wakeAt !== null || clock() < current.pickUpBy || isBusy) return;
      if (current.isWoken) failures.set(agentId, { at: clock(), error: new WakeError("silent") });
      return callOff(current, failures.get(agentId)?.error ?? new HelperError(NOT_THERE, isAway));
    }
    if (Math.min(quiet, clock() - current.seenAt) < (current.isTelling ? BREAK_MS : SILENCE_MS)) return;
    // Another window of it is there, and has not had the text yet.
    const [other] = waitersOf(agentId);
    if (other === undefined) callOff(current, new HelperError(WENT_AWAY, isAway));
    else give(current, other);
  }

  const isHere = (agentId: string): boolean => isWaiting(agentId) || Math.min(since(waitedAt, agentId), since(heardAt, agentId)) < STILL_HERE_MS;

  /** Null for an agent that is not there and is not expected either. */
  function pickUpBy(agentId: string): number | null {
    const now = clock();
    if (isWaiting(agentId) || since(waitedAt, agentId) < LISTENING_MS) return now + PICK_UP_MS;
    if (since(leftAt, agentId) < BLINK_MS) return now - since(leftAt, agentId) + BLINK_MS;
    // One that can be woken is, and nobody has to hope that it comes back by itself.
    if (!waker.canWake(agentId) && !waitedAt.has(agentId) && now - startedAt < RETURN_MS) return Math.max(now + PICK_UP_MS, startedAt + RETURN_MS);
    return null;
  }

  return {
    heard: (agentId) => void heardAt.set(agentId, clock()),

    isListening: (agentId) => isWaiting(agentId) || since(waitedAt, agentId) < LISTENING_MS || (open !== null && open.agentId === agentId && open.isTaken),

    ask(agentId, text, signal, onWoken = () => undefined, earlier = "") {
      return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const now = clock();
        const failure = failures.get(agentId);
        if (failure !== undefined && now - failure.at < REST_MS && waker.canWake(agentId)) throw failure.error;
        const canWake = waker.canWake(agentId);
        const isComing = canWake && isWaking(agentId);
        const until = isComing ? (wokenAt.get(agentId) ?? now) + WAKE_MS : (pickUpBy(agentId) ?? (canWake ? now : null));
        if (until === null) throw new HelperError(NOT_THERE, isAway);
        const turn: TextTurn = { id: `text_${randomUUID()}`, text, instructions, expiresAt: new Date(now + answerMs + (canWake ? WAKE_MS : 0)).toISOString() };
        const onAbort = (): void => callOff(mine, signal.reason);
        const mine: Open = {
          agentId,
          turn,
          isTaken: false,
          seenAt: now,
          isTelling: false,
          pickUpBy: until,
          wakeAt: !canWake || isComing ? null : isHere(agentId) ? Math.min(now + STILL_HERE_MS, Math.max(now, until)) : now,
          isWoken: isComing,
          earlier,
          isNew: false,
          signal,
          onWoken,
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
        if (open !== mine || mine.isTaken) return;
        if (mine.wakeAt === now) wake(mine);
        // It was started for a text that is over, and the owner has heard nothing of that about this one.
        else if (isComing) onWoken();
      });
    },

    next(agentId, { waitMs, workingOn: named }, signal) {
      if (signal.aborted) return Promise.reject(signal.reason);
      // Some chat apps send null for whatever the agent has left out, and waking can start two of their agents.
      const workingOn = named === null && waker.canWake(agentId) ? undefined : named;
      return new Promise((resolve, reject) => {
        const leave = (): void => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          waiters.delete(waiter);
        };
        const isOver = (): boolean => typeof workingOn === "string" && !isOpenFor(agentId, workingOn);
        const waiter: Waiter = {
          agentId,
          workingOn,
          finish(turn) {
            leave();
            waitedAt.set(agentId, clock());
            believes.set(agentId, isChosen(agentId));
            const isTaken = turn === null && waker.canWake(agentId) && open !== null && open.isTaken && open.turn.id !== workingOn && isOpenFor(agentId, open.turn.id);
            const result: TextWaitResult = { isChosen: turn !== null || isChosen(agentId), turn, isOver: isOver(), isTaken };
            resolve(result);
          },
        };
        const onAbort = (): void => {
          leave();
          if (!isWaiting(agentId)) {
            // It hung up, so it is gone, or its connection is. Either way it may come back for the text.
            waitedAt.set(agentId, -Infinity);
            leftAt.set(agentId, clock());
            newOnes.add(agentId);
          }
          reject(signal.reason);
        };
        const timer = setTimeout(() => waiter.finish(null), waitMs);
        signal.addEventListener("abort", onAbort, { once: true });
        if (!isWaiting(agentId) && Math.min(...[waitedAt, leftAt, heardAt].map((times) => since(times, agentId))) >= LISTENING_MS) newOnes.add(agentId);
        waiters.add(waiter);
        cameAt.set(agentId, clock());
        failures.delete(agentId);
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

    trouble: (agentId) => failures.get(agentId)?.error.trouble ?? null,

    tryAgain: (agentId) => void failures.delete(agentId),

    forget(agentId) {
      if (open?.agentId === agentId) callOff(open, isReplaced());
      for (const waiter of waitersOf(agentId)) waiter.finish(null);
      for (const known of [waitedAt, leftAt, heardAt, cameAt, wokenAt, failures, believes, newOnes]) known.delete(agentId);
    },

    startOver(agentId) {
      newOnes.add(agentId);
      if (open?.agentId === agentId) release(open);
      for (const waiter of waitersOf(agentId)) waiter.finish(null);
    },
  };
}
