import { randomUUID } from "node:crypto";
import type { PhoneStatus } from "@browsernet/contracts";
import { z } from "zod";
import type { TextShopper } from "./shopper.ts";

const ThreadSchema = z.object({ spaceId: z.string(), senderId: z.string() });
/** Where the owner's conversation is at the service. */
export type Thread = z.infer<typeof ThreadSchema>;

export type PhoneEvent =
  /**
   * The text is null when it was a picture, a voice message or the like. The time is by the service's clock.
   * `isForgeable` when it did not come over iMessage: anybody can send an SMS that names another sender.
   */
  | { kind: "text"; id: string; from: string; isForgeable: boolean; thread: Thread; text: string | null; at: number }
  | { kind: "undelivered"; id: string; spaceId: string; reason: string }
  /** Something came that could not be read. It is passed over, or nothing after it would ever be read. */
  | { kind: "unreadable"; error: unknown }
  /** Nothing comes in for now. Whoever says this keeps trying, and goes on after the last item. */
  | { kind: "cut_off"; error: unknown };

export interface PhoneItem {
  /** Listening from here on gives everything after this item. */
  cursor: number;
  /** Null for anything that does not matter here. */
  event: PhoneEvent | null;
}

/** The owner's place at the service. */
export interface PhoneSeat {
  /** Null when the service would not say. It then cannot be given back. */
  id: string | null;
  /** The number that the owner texts. Null when the service would not say. */
  number: string | null;
}

/** A service that carries texts to and from the owner's phone. */
export interface PhoneService {
  /** Whose texts these are. A cursor of one account means nothing in another. */
  account: string;
  /** How much time there has to be between two texts to one phone, for the second one not to arrive first. */
  gapMs: number;
  /** Rejects with what is wrong when the account cannot be used. */
  check(signal: AbortSignal): Promise<void>;
  /** Makes room for the owner, or finds the place that they have already. Rejects with what is wrong. */
  seat(owner: string, signal: AbortSignal): Promise<PhoneSeat>;
  /** Gives the place back, so that somebody else can have it. */
  release(seatId: string, signal: AbortSignal): Promise<void>;
  /** Hands over one item at a time until it is cut off. From 0, it starts with what comes next. */
  listen(cursor: number, handle: (item: PhoneItem) => Promise<void>, signal: AbortSignal): Promise<void>;
  /** Sends a text once, however often it is called with the same key. The time is by the service's clock. */
  send(thread: Thread, text: string, key: string, signal: AbortSignal): Promise<{ id: string; at: number }>;
  /** Shows that an answer is being written. */
  showTyping(thread: Thread, signal: AbortSignal): Promise<void>;
}

/** The message is a full sentence for the owner. */
export class PhoneError extends Error {
  /** Whether this one text can never be sent, while others can. */
  readonly isAboutText: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, { isAboutText = false, retryAfterMs, cause }: { isAboutText?: boolean; retryAfterMs?: number | undefined; cause?: unknown } = {}) {
    super(message, { cause });
    this.name = "PhoneError";
    this.isAboutText = isAboutText;
    this.retryAfterMs = retryAfterMs;
  }
}

const SentSchema = z.object({
  /** Everything up to this message is on the phone. */
  last: z.object({ id: z.string(), at: z.string() }).nullable(),
  /** The latest ones, with the service's ID and time. */
  recent: z.array(z.object({ id: z.string(), serviceId: z.string(), at: z.number() })),
});

const StateSchema = z.object({
  account: z.string(),
  cursor: z.number().int().min(0),
  thread: ThreadSchema.nullable(),
  /** By conversation. The practice shop and the real stores share the phone, and a text is only ever for one of them. */
  sent: z.record(z.string(), SentSchema),
});

export interface PhoneLineOptions {
  texts: Pick<TextShopper, "conversation" | "take" | "onChange">;
  service: PhoneService;
  /** The owner's phone number or Apple Account address, as `readOwner` returns it. Nobody else gets an answer. */
  owner: string;
  /** The number that the owner texts, when it is known. */
  number: string | null;
  /** Tells the practice shop's conversation from the one about real stores. */
  conversation: string;
  /** Answers a text that is not for the conversation, which then neither keeps nor sees it. Null for all others. */
  aside?: (text: string) => string | null;
  /** Holds the state of the connection. The same one for every conversation. */
  store: { load(): Promise<unknown>; save(value: unknown): Promise<void> };
  clock?: () => number;
  /** The first wait after a problem. It doubles up to a minute. */
  retryMs?: number;
  report?: (context: string, error: unknown) => void;
}

export interface PhoneLine {
  status(): PhoneStatus;
  /**
   * Sends something that is no part of the conversation, and that its owner's agent never sees. Resolves with
   * the service's ID of the text, or with null when the owner has to text first. Rejects when it could not be sent.
   */
  sendAside(text: string): Promise<string | null>;
  /** The owner has to text another number from now on. */
  setNumber(number: string | null): void;
  close(): Promise<void>;
}

const MAX_RECENT = 100;
const MAX_RETRY_MS = 60_000;
/** What a line starts with when its owner has already texted. */
export const newLineState = (account: string, cursor: number, thread: Thread): unknown => StateSchema.parse({ account, cursor, thread, sent: {} });

/** Between the service having a text and the owner seeing it. */
const DELIVERY_MS = 1_500;
/** A connection that held this long was a good one, so the next problem is a new one. */
const STEADY_MS = 60_000;
const MAX_TEXT = 2_000;

/**
 * A phone number or an Apple Account address, in the one form that can be compared. Null for anything else.
 * People in the US and Canada leave their country code out, and their numbers can be told by their form.
 */
export function readOwner(value: string): string | null {
  const text = value.trim().toLowerCase();
  if (z.email().safeParse(text).success) return text;
  const digits = text.replace(/[\s().-]/g, "");
  const number = /^1?[2-9]\d{2}[2-9]\d{6}$/.test(digits) ? `+1${digits.slice(-10)}` : digits;
  // Numbers under +1 all have the same length, so one digit too many or too few is a slip.
  return /^\+(?:1[2-9]\d{9}|[2-9]\d{6,14})$/.test(number) ? number : null;
}

/** All that have one or two digits. Every other one has three. */
const SHORT_COUNTRY_CODE = /^\+(?:[17]|2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58])/;

/**
 * Enough for the owner to recognize it, and not enough for somebody who looks over their shoulder. The country code is
 * in it, because a number that was written without one may have been read as one from the US.
 */
export function hintAt(handle: string): string {
  const at = handle.lastIndexOf("@");
  return at > 0 ? `${handle.slice(0, 1)}***${handle.slice(at)}` : `${SHORT_COUNTRY_CODE.exec(handle)?.[0] ?? handle.slice(0, 4)} ... ${handle.slice(-4)}`;
}

const defaultReport = (context: string, error: unknown): void => console.error(`[browsernet/texting] ${context}: ${error instanceof Error ? error.name : "unknown error"}`);

/** Carries the conversation to the owner's phone and back. Each of their texts is dealt with once, and each answer is sent once. */
export async function openPhoneLine({ texts, service, owner, number, conversation, aside = () => null, store, clock = Date.now, retryMs = 1_000, report = defaultReport }: PhoneLineOptions): Promise<PhoneLine> {
  const saved = StateSchema.safeParse(await store.load()).data;
  const state = saved?.account === service.account ? saved : { account: service.account, cursor: 0, thread: null, sent: {} };
  const sent = (state.sent[conversation] ??= { last: null, recent: [] });
  const closing = new AbortController();
  let ownNumber = number;
  let isListening = false;
  let listenProblem: string | null = null;
  let sendProblem: string | null = null;
  let stranger: string | null = null;
  let hasForgeable = false;
  /** Ends the wait before the next attempt to send. */
  let hurry: () => void = () => undefined;
  let sending: Promise<void> | null = null;
  let lastSent: Promise<unknown> = Promise.resolve();
  /** By a clock that nobody sets. Just before a restart, a text may have gone out as well. */
  let sentAt: number | null = sent.recent.length > 0 ? performance.now() : null;
  const typing = new Set<Promise<void>>();
  /** Failures of texts that this does not know the ID of yet. The news can overtake the answer to the request. */
  const early = new Map<string, string>();

  const save = (): Promise<void> => store.save(state);

  /** For what may still take a while when the connection ends. A text that was not dealt with by then comes again. */
  const stopped = new Promise<never>((_, reject) => closing.signal.addEventListener("abort", () => reject(closing.signal.reason), { once: true }));
  stopped.catch(() => undefined);

  /** Sends one text after the other, whatever they are about, with some time in between. */
  function sendApart(thread: Thread, text: string, key: string): Promise<{ id: string; at: number }> {
    const result = lastSent.then(async () => {
      const wait = sentAt === null ? 0 : sentAt + service.gapMs - performance.now();
      if (wait > 0) await Promise.race([new Promise((resolve) => setTimeout(resolve, wait).unref()), stopped]);
      // A sign of typing that came after the text would stay on the screen.
      while (typing.size > 0) await Promise.all(typing);
      closing.signal.throwIfAborted();
      const answer = await service.send(thread, text, key, closing.signal);
      sentAt = performance.now();
      return answer;
    });
    lastSent = result.catch(() => undefined);
    return result;
  }

  function pause(attempt: number, error: unknown, onStart: (end: () => void) => void = () => undefined): Promise<void> {
    // The end of a connection can be the end of everything, and then nothing would cut the wait short.
    if (closing.signal.aborted) return Promise.resolve();
    const wanted = error instanceof PhoneError ? (error.retryAfterMs ?? 0) : 0;
    const wait = Math.max(wanted, Math.min(retryMs * 2 ** attempt, MAX_RETRY_MS));
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        closing.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, wait);
      closing.signal.addEventListener("abort", done);
      onStart(done);
    });
  }

  function problemOf(context: string, error: unknown): string {
    if (error instanceof PhoneError) return error.message;
    report(context, error);
    return "The connection to your phone has a problem.";
  }

  /** What the owner wrote before this conversation reached their phone was never for it, and neither were our answers. */
  function startHere(): void {
    const last = texts.conversation().messages.at(-1);
    sent.last ??= { id: last?.id ?? "", at: last?.at ?? new Date(0).toISOString() };
  }

  function noteUndelivered(serviceId: string, reason: string): void {
    const index = sent.recent.findIndex((text) => text.serviceId === serviceId);
    if (index < 0) return void early.set(serviceId, reason);
    // The owner has not seen it, so a YES cannot be for it.
    sent.recent.splice(index, 1);
    sendProblem = `My last text did not reach your phone. ${reason}`;
  }

  function nextToSend() {
    const { last } = sent;
    if (last === null) return undefined;
    const { messages } = texts.conversation();
    const index = messages.findIndex(({ id }) => id === last.id);
    // Only the latest messages are kept, so the last one that was sent may be gone.
    const rest = index >= 0 ? messages.slice(index + 1) : messages.filter(({ at }) => at > last.at);
    return rest.find(({ from }) => from === "browsernet");
  }

  async function sendAll(): Promise<void> {
    let attempt = 0;
    while (!closing.signal.aborted && state.thread !== null) {
      const next = nextToSend();
      if (next === undefined) return;
      const { thread } = state;
      try {
        // The key stays the same when it is sent again, also after a restart.
        const { id, at } = await sendApart(thread, next.text, `browsernet-${next.id}-${thread.spaceId}`);
        sendProblem = null;
        sent.recent.push({ id: next.id, serviceId: id, at });
        sent.recent.splice(0, sent.recent.length - MAX_RECENT);
        const reason = early.get(id);
        if (reason !== undefined) noteUndelivered(id, reason);
        early.clear();
      } catch (error) {
        if (closing.signal.aborted) return;
        sendProblem = problemOf("could not send a text", error);
        if (!(error instanceof PhoneError) || !error.isAboutText) {
          await pause(attempt, error, (end) => (hurry = end));
          attempt += 1;
          continue;
        }
      }
      attempt = 0;
      sent.last = { id: next.id, at: next.at };
      await save().catch((error: unknown) => report("could not save the state of the phone", error));
    }
  }

  function startSending(): void {
    if (closing.signal.aborted || sending !== null) return;
    sending = sendAll().finally(() => {
      sending = null;
      // Something may have come in just as it finished.
      if (!closing.signal.aborted && state.thread !== null && nextToSend() !== undefined) startSending();
    });
  }

  function shownFor(messageId: string, at: number): number | null {
    const found = sent.recent.find(({ id }) => id === messageId);
    const time = found === undefined ? -1 : at - found.at - DELIVERY_MS;
    return time < 0 ? null : time;
  }

  function showTyping(thread: Thread): void {
    if (!texts.conversation().working) return;
    const shown = service.showTyping(thread, closing.signal).catch(() => undefined);
    typing.add(shown);
    void shown.finally(() => typing.delete(shown));
  }

  async function sendAside(text: string): Promise<string | null> {
    if (state.thread === null) return null;
    return (await sendApart(state.thread, text, `browsernet-${randomUUID()}`)).id;
  }

  async function handle({ cursor, event }: PhoneItem): Promise<void> {
    if (event?.kind === "cut_off") {
      isListening = false;
      listenProblem = problemOf("could not listen for texts", event.error);
      return;
    }
    // Everybody whose line shares the connection hears of it.
    if (event?.kind === "undelivered" && event.spaceId !== state.thread?.spaceId) return;
    isListening = true;
    listenProblem = null;
    if (event?.kind === "text") {
      if (owner !== (readOwner(event.from) ?? event.from)) {
        stranger = hintAt(event.from);
      } else if (event.isForgeable) {
        hasForgeable = true;
      } else {
        stranger = null;
        hasForgeable = false;
        state.thread = event.thread;
        startHere();
        const { id, text, at } = event;
        const answer = text === null ? null : aside(text);
        if (answer !== null) {
          await sendAside(answer).catch((error: unknown) => {
            // It comes again after the restart.
            if (closing.signal.aborted) throw error;
            report("could not answer a text", error);
          });
          state.cursor = cursor;
          return save();
        }
        const taken = texts.take({ id: `phone:${id}`, text: text?.trim() ? text.trim().slice(0, MAX_TEXT) : null, shownFor: (messageId) => shownFor(messageId, at) });
        await Promise.race([taken, stopped]);
        showTyping(event.thread);
        // The owner has just shown that texts can be sent to them again.
        hurry();
        startSending();
      }
    } else if (event?.kind === "undelivered") {
      noteUndelivered(event.id, event.reason);
    } else if (event?.kind === "unreadable") {
      report("could not read something from the phone", event.error);
    }
    state.cursor = cursor;
    await save();
  }

  async function listen(): Promise<void> {
    let attempt = 0;
    while (!closing.signal.aborted) {
      const since = clock();
      let problem: unknown;
      try {
        await service.listen(state.cursor, handle, closing.signal);
      } catch (error) {
        if (closing.signal.aborted) return;
        problem = error;
        listenProblem = problemOf("could not listen for texts", error);
      }
      isListening = false;
      if (clock() - since > STEADY_MS) attempt = 0;
      await pause(attempt, problem);
      attempt += 1;
    }
  }

  if (state.thread !== null) startHere();
  const unsubscribe = texts.onChange(startSending);
  const listening = listen();
  startSending();

  return {
    sendAside,
    setNumber: (next) => void (ownNumber = next),
    status() {
      const known = { owner: hintAt(owner), number: ownNumber };
      const problem = listenProblem ?? sendProblem;
      if (problem !== null) return { state: "trouble", ...known, problem };
      if (!isListening) return { state: "connecting", ...known, problem: null };
      const hint = hasForgeable
        ? "A text in your name came as an SMS and not over iMessage, so I did not act on it: anybody can fake the sender of an SMS. If it was you, turn on iMessage in your phone's settings, and send it again as a blue message."
        : stranger === null
          ? null
          : `Somebody texted from ${stranger} and got no answer. If that was you, disconnect and connect again with that number or address.`;
      return { state: state.thread === null ? "waiting" : "connected", ...known, problem: hint };
    },
    async close() {
      unsubscribe();
      closing.abort();
      await Promise.allSettled([listening, sending, ...typing]);
    },
  };
}
