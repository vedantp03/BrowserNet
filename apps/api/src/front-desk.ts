import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { CODE_LENGTH, type PhoneCode, type PhoneCodeAnswer, type PhoneSignIn, type PhoneSignInAnswer, type PhoneSignInRequest } from "@browsernet/contracts";
import { hintAt, newLineState, PhoneError, type PhoneEvent, type PhoneHub, type PhoneSeat, type PhoneService, readOwner, type Thread } from "@browsernet/texting";
import type { People, Person } from "./people.ts";
import { NO_OWNER, type OwnPhone, PHOTON_TIMEOUT_MS } from "./phone.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const CODE_TTL_MS = 10 * MINUTE_MS;
/** Long enough to find the invitation again, or to switch iMessage on. */
const SIGN_IN_TTL_MS = 30 * MINUTE_MS;
const RESEND_MS = 30_000;
/** Of one code. With 8 digits, guessing gets nowhere like this. */
const MAX_TRIES = 6;
/** What browsers can have sent to one phone, whoever sits in front of them. */
const MAX_CODES_PER_HOUR = 5;
const MAX_CODES_PER_DAY = 12;
const MAX_OPEN = 1_000;
/** An invitation shows whether a phone has an account, so nobody can try as many as they like. */
const MAX_PHONES_PER_INVITATION = 5;
const MAX_UNDELIVERED = 100;
const MAX_COUNTED = 10_000;
/** How long a request for a place may still take when this closes. Its answer names the place, and without it nobody could give that back. */
const SEAT_GRACE_MS = 5_000;

const FIRST_TEXT = "Hi BrowserNet, this is my phone.";

const SAY = {
  badInvitation: "This invitation does not work. It may have been used already, or be older than 30 days. Ask whoever invited you for a new one.",
  triedInvitation: "This invitation was tried with too many phones. Ask whoever invited you for a new one.",
  tooManySignIns: "Too many people are joining right now. Try again in half an hour.",
  wrongCode: "That is not the code. Check the latest text from BrowserNet.",
  otherCode: "That code is for another page that asked for one. Use the text that came for this page, or get a new code.",
  codeOver: "This code has run out or was wrong too often. Get a new one.",
  lateInvitation: "Your invitation was used by somebody else in the meantime. Ask whoever invited you for a new one.",
  noNumber: "The service that carries the texts did not give a number to text. Try again later.",
  undelivered: "The code did not reach your phone. Get a new one, or text BrowserNet again.",
  trouble: "BrowserNet cannot send texts right now. Try again in a few minutes.",
  signInOver: "That sign-in is over. Start again on BrowserNet's sign-in page.",
  notHere: "That code goes into the BrowserNet page that asked for it. Here it does nothing.",
} as const;

interface Code {
  digits: string;
  until: number;
  triesLeft: number;
  sentAt: number;
  /** The text that it went out with, at the service. Null for one that is not sent yet, or was not sent from here. */
  textId: string | null;
}

/** One browser that wants in. */
interface Attempt {
  id: string;
  /** Tells it apart from others for the same phone, in a text. */
  label: string;
  owner: string;
  state: PhoneSignIn["state"];
  number: string | null;
  problem: string | null;
  expiresAt: number;
  /** Works in no other browser, so nobody can use up somebody else's tries. Only windows that join with the same phone share one. */
  code: Code | null;
  /** Set when a new account is to be made. */
  joining: { invitation: string; seat: PhoneSeat; thread: Thread | null } | null;
}

/** A place at the service on its way to somebody. */
interface Taken {
  got: string | null;
  /** The places that were given back in the meantime. */
  gone: Set<string>;
}

export interface FrontDeskOptions {
  people: People;
  service: PhoneService;
  hub: Pick<PhoneHub, "latest">;
  /** The phone of somebody who has an account. Rejects when it is out of order. */
  phoneOf: (person: Person) => Promise<OwnPhone>;
  /** Where the console is. */
  consoleUrl: string;
  /** Phones whose requests are counted. Only tests change it. */
  maxCounted?: number;
  clock?: () => number;
  report?: (context: string, error: unknown) => void;
}

/** Signs people in with a code that goes to their phone. */
export interface FrontDesk {
  start(request: PhoneSignInRequest): Promise<PhoneSignInAnswer>;
  get(id: string): PhoneSignIn | null;
  sendNewCode(id: string): PhoneSignInAnswer | null;
  enter(id: string, entry: PhoneCode): Promise<PhoneCodeAnswer | null>;
  /** Takes the texts of phones that have no account yet, and what could not be delivered. */
  receive(event: Extract<PhoneEvent, { kind: "text" | "undelivered" }>): Promise<void>;
  /** The answer to a text from a phone with an account, when it has to do with signing in. */
  aside(owner: string, text: string): string | null;
  /** Whether a text holds a code that would let somebody in now. Nobody but the owner may get to see one. */
  holdsCode(owner: string, text: string): boolean;
  /** Gives a place back when nobody has it and its time on the list is over. When this fails, it stays on the list. */
  giveBack(seatId: string): Promise<void>;
  close(): Promise<void>;
}

const defaultReport = (context: string, error: unknown): void => console.error(`[browsernet/sign-in] ${context}: ${error instanceof Error ? error.message : "unknown error"}`);

export function openFrontDesk({ people, service, hub, phoneOf, consoleUrl, maxCounted = MAX_COUNTED, clock = Date.now, report = defaultReport }: FrontDeskOptions): FrontDesk {
  const attempts = new Map<string, Attempt>();
  /** The phones that each invitation was tried with. */
  const triedWith = new Map<string, Set<string>>();
  /** When browsers asked for codes, for each phone. What a page says hangs on nothing else, so that it does not give away who has an account. */
  const asked = new Map<string, number[]>();
  /** When codes went out because of that. Only for phones that can get any, so nobody can make this forget one of them. */
  const sent = new Map<string, number[]>();
  const queues = new Map<string, Promise<unknown>>();
  /** Places at the service that are being given back right now. */
  const leaving = new Map<string, Promise<void>>();
  /** Everybody who is getting a place right now. */
  const taking = new Set<Taken>();
  /** The latest texts that did not arrive. The news can overtake the answer to the request. */
  const undelivered = new Set<string>();
  const closing = new AbortController();
  const closed = new AbortController();
  const soon = (): AbortSignal => AbortSignal.any([closing.signal, AbortSignal.timeout(PHOTON_TIMEOUT_MS)]);

  /** One thing at a time for each phone, so that it never gets two accounts. Nobody waits for somebody else's. */
  function inTurn<T>(owner: string, work: () => Promise<T>): Promise<T> {
    const start = async (): Promise<T> => {
      if (closing.signal.aborted) throw new Error("BrowserNet is closing");
      return work();
    };
    const turn = (queues.get(owner) ?? Promise.resolve()).then(start, start);
    const ended = turn.then(
      () => undefined,
      () => undefined,
    );
    queues.set(owner, ended);
    void ended.then(() => queues.get(owner) === ended && queues.delete(owner));
    return turn;
  }

  const minutes = CODE_TTL_MS / MINUTE_MS;
  /** Phones fill in a code whose last line names the page that it is for, and on no other page. */
  const boundTo = new URL(consoleUrl).protocol === "https:" ? `\n\n@${new URL(consoleUrl).host} #` : null;
  const codeText = (code: string): string =>
    `${code} is your BrowserNet code. It works for ${minutes} minutes, on the page where you asked for it. Do not give it to anybody. If you did not ask for it, you can ignore this.${boundTo === null ? "" : `${boundTo}${code}`}`;

  const isLive = (code: Code | null): code is Code => code !== null && code.until > clock() && code.triesLeft > 0;
  const isJustSent = (code: Code | null): boolean => code !== null && clock() - code.sentAt < RESEND_MS;
  const newCode = (): Code => ({ digits: String(randomInt(10 ** CODE_LENGTH)).padStart(CODE_LENGTH, "0"), until: clock() + CODE_TTL_MS, triesLeft: MAX_TRIES, sentAt: clock(), textId: null });

  function isWithinLimits(counts: Map<string, number[]>, owner: string): boolean {
    const times = (counts.get(owner) ?? []).filter((at) => clock() - at < 24 * HOUR_MS);
    const isFine = times.length < MAX_CODES_PER_DAY && times.filter((at) => clock() - at < HOUR_MS).length < MAX_CODES_PER_HOUR;
    // To the end, so that the one at the beginning was not asked for the longest.
    counts.delete(owner);
    counts.set(owner, isFine ? [...times, clock()] : times);
    return isFine;
  }

  /** Counts a code that a browser asks for. False when the phone has had enough of them, and has to ask itself. */
  function mayAsk(owner: string): boolean {
    const isFine = isWithinLimits(asked, owner);
    const [oldest] = asked.keys();
    if (oldest !== undefined && asked.size > maxCounted) asked.delete(oldest);
    return isFine;
  }
  const maySend = (owner: string): boolean => isWithinLimits(sent, owner);

  const request = ({ label }: Attempt): string => `CODE ${label}`;

  function toText(attempt: Attempt): PhoneSignIn["toText"] {
    const { state, number, joining, owner } = attempt;
    // Without a number, because that would give away that there is an account. They have the conversation.
    if (state === "ask_by_text") return { number: null, text: request(attempt) };
    if (number === null || (state !== "text_first" && state !== "not_imessage")) return null;
    // Whoever has an account may text about anything, also while somebody else has their number on a page.
    return { number, text: joining !== null && people.find(owner) === null ? FIRST_TEXT : request(attempt) };
  }

  const shown = (attempt: Attempt): PhoneSignIn => ({
    id: attempt.id,
    state: attempt.state,
    isNew: attempt.joining !== null,
    phone: hintAt(attempt.owner),
    toText: toText(attempt),
    request: attempt.joining === null ? request(attempt) : null,
    resendAt: new Date((attempt.code?.sentAt ?? 0) + RESEND_MS).toISOString(),
    expiresAt: new Date(attempt.expiresAt).toISOString(),
    problem: attempt.problem,
  });

  const isInUse = (seatId: string): boolean => [...taking].some(({ got }) => got === seatId) || [...attempts.values()].some(({ joining }) => joining?.seat.id === seatId);

  /** Releases a place if `isFree` says so. It is asked at the last moment, because what was read before may be old by now. */
  function release(seatId: string, isFree: () => Promise<boolean>): Promise<void> {
    if (isInUse(seatId)) return Promise.resolve();
    const known = leaving.get(seatId);
    if (known !== undefined) return known;
    const work = (async () => {
      try {
        if (!(await isFree())) return;
        await service.release(seatId, soon());
        await people.letGoOfSeat(seatId);
      } catch (error) {
        // It stays on the list of overdue ones.
        report("could not give a place at the phone service back", error);
      } finally {
        leaving.delete(seatId);
        for (const { gone } of taking) gone.add(seatId);
      }
    })();
    leaving.set(seatId, work);
    return work;
  }

  const giveBack = (seatId: string, early = false): Promise<void> => release(seatId, () => people.claimSeat(seatId, early));

  // A little longer than the sign-in, which gives it back itself when it ends in time.
  const holdSeat = (seatId: string): Promise<void> => people.holdSeat(seatId, clock() + SIGN_IN_TTL_MS + 2 * MINUTE_MS);

  /** The service gives a phone that comes back the same place, also one that is just being given back. */
  async function takeSeat(owner: string, taken: Taken): Promise<PhoneSeat> {
    for (;;) {
      taken.gone.clear();
      const seat = await service.seat(owner, AbortSignal.any([closed.signal, AbortSignal.timeout(PHOTON_TIMEOUT_MS)]));
      if (seat.id === null) return seat;
      while (leaving.has(seat.id)) await leaving.get(seat.id);
      if (taken.gone.has(seat.id)) continue;
      taken.got = seat.id;
      try {
        await holdSeat(seat.id);
      } catch (error) {
        // It is on no list, so this is the only chance to give it back.
        taken.got = null;
        await release(seat.id, async () => true);
        throw error;
      }
      return seat;
    }
  }

  function drop(attempt: Attempt): void {
    attempts.delete(attempt.id);
    const seatId = attempt.joining?.seat.id ?? null;
    // In turn, because this phone may be getting its account right now. When this closes first, the place is given back after the next start.
    if (seatId !== null) void inTurn(attempt.owner, () => giveBack(seatId, true)).catch(() => undefined);
  }

  function dropExpired(): void {
    for (const attempt of [...attempts.values()]) if (attempt.expiresAt <= clock()) drop(attempt);
    for (const counts of [asked, sent]) for (const [owner, times] of counts) if (clock() - (times.at(-1) ?? 0) > 24 * HOUR_MS) counts.delete(owner);
  }

  async function tidyUp(): Promise<void> {
    dropExpired();
    try {
      await people.refresh();
      for (const id of await people.overdueSeats()) await giveBack(id);
    } catch (error) {
      report("could not look for places to give back", error);
    }
  }

  const find = (id: string): Attempt | null => {
    const attempt = attempts.get(id);
    return attempt === undefined || attempt.expiresAt <= clock() ? null : attempt;
  };

  const waitingFor = (owner: string): Attempt[] => [...attempts.values()].filter((attempt) => attempt.owner === owner && attempt.expiresAt > clock());

  function setAll(owner: string, from: PhoneSignIn["state"][], changes: Partial<Pick<Attempt, "state" | "problem">>): void {
    for (const attempt of waitingFor(owner)) if (from.includes(attempt.state)) Object.assign(attempt, changes);
  }

  const reasonOf = (error: unknown): string => {
    if (error instanceof PhoneError) return error.message;
    report("could not send a code", error);
    return SAY.trouble;
  };

  function noteSent(code: Code, textId: string): void {
    code.textId = textId;
    if (undelivered.has(textId)) noteUndelivered(textId);
  }

  function noteUndelivered(textId: string): void {
    undelivered.add(textId);
    for (const oldest of undelivered) if (undelivered.size > MAX_UNDELIVERED) undelivered.delete(oldest);
    for (const attempt of attempts.values()) {
      if (attempt.state === "code_sent" && attempt.code?.textId === textId) Object.assign(attempt, { state: "trouble", code: null, problem: SAY.undelivered });
    }
  }

  /** To somebody who has an account. Their first text of all was long ago, but the way back to them can get lost. */
  async function sendCode(person: Person, attempt: Attempt, code: Code): Promise<void> {
    const change = (changes: Partial<Attempt>): void => {
      // Another code may have been asked for by now.
      if (attempt.code === code && attempt.state === "code_sent") Object.assign(attempt, changes);
    };
    const fail = (error: unknown): void => change({ state: "trouble", code: null, problem: reasonOf(error) });
    try {
      const phone = await phoneOf(person);
      const textId = await phone.sendAside(codeText(code.digits)).catch((error: unknown) => {
        report("could not send a code the usual way", error);
        return null;
      });
      if (textId !== null) return noteSent(code, textId);
      const number = await phone.renewSeat();
      if (number === null) return fail(new PhoneError(SAY.noNumber));
      change({ state: "text_first", code: null, number });
    } catch (error) {
      fail(error);
    }
  }

  /** Sends a code because a browser asks for it. */
  function sendTo(attempt: Attempt): void {
    if (!mayAsk(attempt.owner)) return void Object.assign(attempt, { state: "ask_by_text", code: null, problem: null });
    const code = newCode();
    Object.assign(attempt, { state: "code_sent", code, problem: null });
    const person = people.find(attempt.owner);
    // Nobody is told whether there is an account. The page looks the same either way.
    if (person !== null && maySend(attempt.owner)) void sendCode(person, attempt, code);
  }

  /** Null when too many people are joining. */
  function open(owner: string, changes: Partial<Attempt>): Attempt | null {
    if (attempts.size >= MAX_OPEN) {
      // Somebody who is joining has more to lose than somebody who only has to ask again.
      const oldest = [...attempts.values()].find(({ joining }) => joining === null);
      if (oldest === undefined) return null;
      attempts.delete(oldest.id);
    }
    const taken = new Set(waitingFor(owner).map(({ label }) => label));
    let label: string;
    do label = String(randomInt(10_000)).padStart(4, "0");
    while (taken.has(label));
    const attempt: Attempt = { id: randomBytes(32).toString("base64url"), label, owner, state: "code_sent", number: null, problem: null, expiresAt: clock() + SIGN_IN_TTL_MS, code: null, joining: null, ...changes };
    attempts.set(attempt.id, attempt);
    return attempt;
  }

  async function join(owner: string, invitation: string, taken: Taken): Promise<PhoneSignInAnswer> {
    // One phone at a time for each invitation, or a single one could take all the places.
    const dropOthers = (): void => {
      for (const attempt of [...attempts.values()]) if (attempt.joining?.invitation === invitation && attempt.owner !== owner) drop(attempt);
    };
    dropOthers();
    const known = waitingFor(owner).find(({ joining }) => joining !== null)?.joining;
    let seat = known?.seat;
    try {
      if (seat === undefined) seat = await takeSeat(owner, taken);
      else if (seat.id !== null) await holdSeat(seat.id);
    } catch (error) {
      return { problem: reasonOf(error) };
    }
    if (seat.number === null) return { problem: SAY.noNumber };
    // Somebody else may have come with the same invitation while the service was asked.
    dropOthers();
    const thread = known?.thread ?? null;
    const attempt = open(owner, { state: "text_first", number: seat.number, joining: { invitation, seat, thread } });
    if (attempt === null) return { problem: SAY.tooManySignIns };
    // They have texted already, for a sign-in that they left.
    if (thread !== null && mayAsk(owner) && maySend(owner)) await textCode(owner, thread);
    return { signIn: shown(attempt) };
  }

  /** For somebody who is joining, and has shown with a text that they can be reached. */
  async function textCode(owner: string, thread: Thread): Promise<void> {
    const windows = waitingFor(owner).filter(({ joining }) => joining !== null);
    for (const { joining } of windows) if (joining !== null) joining.thread = thread;
    const last = windows.map(({ code }) => code).find((code) => isLive(code) && isJustSent(code)) ?? null;
    const code = last ?? newCode();
    for (const attempt of windows) attempt.code = code;
    try {
      const text = last === null ? await service.send(thread, codeText(code.digits), `browsernet-code-${randomBytes(16).toString("hex")}`, soon()) : null;
      setAll(owner, ["text_first", "not_imessage", "trouble"], { state: "code_sent", problem: null });
      if (text !== null) noteSent(code, text.id);
    } catch (error) {
      const problem = reasonOf(error);
      // Without the code, so that their next text brings another one.
      for (const attempt of windows) if (attempt.code === code) Object.assign(attempt, { state: "trouble", code: null, problem });
    }
  }

  const holdsCode = (owner: string, text: string): boolean => {
    // However it is written, because whoever reads it would understand it too.
    const typed = text.normalize("NFKC").replace(/\D/g, "");
    return waitingFor(owner).some(({ code }) => isLive(code) && typed.includes(code.digits));
  };

  function get(id: string): PhoneSignIn | null {
    const attempt = find(id);
    return attempt && shown(attempt);
  }

  const sweeper = setInterval(() => void tidyUp(), MINUTE_MS);
  sweeper.unref();

  return {
    async start({ phone, invitation: typed }) {
      const owner = readOwner(phone);
      if (owner === null) return { problem: NO_OWNER };
      void tidyUp();
      await people.refresh();
      if (typed !== undefined && typed !== "") {
        const invitation = await people.findInvitation(typed);
        if (invitation === null) return { problem: SAY.badInvitation };
        const phones = triedWith.get(invitation) ?? new Set();
        if (!phones.has(owner) && phones.size >= MAX_PHONES_PER_INVITATION) return { problem: SAY.triedInvitation };
        triedWith.set(invitation, phones.add(owner));
        const joined = await inTurn(owner, async () => {
          // Another window may have made the account while this one waited.
          if (people.find(owner) !== null) return null;
          const taken: Taken = { got: null, gone: new Set() };
          taking.add(taken);
          return join(owner, invitation, taken).finally(() => taking.delete(taken));
        });
        if (joined !== null) return joined;
      }
      const attempt = open(owner, {});
      if (attempt === null) return { problem: SAY.tooManySignIns };
      sendTo(attempt);
      return { signIn: shown(attempt) };
    },

    get,

    sendNewCode(id) {
      const attempt = find(id);
      if (attempt === null) return null;
      const { owner, state, code, joining } = attempt;
      if (state === "text_first" || state === "not_imessage" || state === "ask_by_text" || isJustSent(code)) return { signIn: shown(attempt) };
      if (joining === null || people.find(owner) !== null) sendTo(attempt);
      else if (joining.thread !== null && mayAsk(owner) && maySend(owner)) void textCode(owner, joining.thread);
      // Any text from the phone brings the next one.
      else Object.assign(attempt, { state: "text_first", problem: null });
      return { signIn: shown(attempt) };
    },

    enter: (id, { code, browser }) =>
      inTurn(find(id)?.owner ?? id, async () => {
        const attempt = find(id);
        if (attempt === null) return null;
        const { owner, joining, code: known } = attempt;
        await people.refresh();
        const person = people.find(owner);
        if (!isLive(known)) return { problem: SAY.codeOver };
        known.triesLeft -= 1;
        const digits = code.replace(/\D/g, "");
        const isCode = (other: Code): boolean => digits.length === CODE_LENGTH && timingSafeEqual(Buffer.from(digits), Buffer.from(other.digits));
        // A phone without an account never got this code, so whoever has it guessed it.
        if (!isCode(known) || (person === null && joining?.thread == null)) {
          if (known.triesLeft === 0) return { problem: SAY.codeOver };
          return { problem: waitingFor(owner).some(({ code: other }) => isLive(other) && other !== known && isCode(other)) ? SAY.otherCode : SAY.wrongCode };
        }
        const added = person !== null || joining?.thread == null ? null : await people.add({ owner, invitation: joining.invitation, seat: joining.seat, lineState: newLineState(service.account, hub.latest(), joining.thread) });
        // Not before, so that it can be entered again when the database did not answer.
        known.triesLeft = 0;
        drop(attempt);
        const theirs = person ?? added;
        if (theirs === null) return { problem: SAY.lateInvitation };
        const session = await people.startSession(theirs.id, browser);
        return session === null ? null : { session, isNew: person === null };
      }),

    async receive(event) {
      if (event.kind === "undelivered") return noteUndelivered(event.id);
      const owner = readOwner(event.from) ?? event.from;
      const waiting = waitingFor(owner).filter(({ joining }) => joining !== null);
      if (waiting.length === 0) return;
      if (event.isForgeable) return setAll(owner, ["text_first"], { state: "not_imessage" });
      if (holdsCode(owner, event.text ?? "")) return void (await service.send(event.thread, SAY.notHere, `browsernet-aside-${event.id}`, soon()));
      await textCode(owner, event.thread);
    },

    aside(owner, text) {
      if (holdsCode(owner, text)) return SAY.notHere;
      const label = /^\W*code\W*(\d{4})\W*$/i.exec(text)?.[1];
      if (label === undefined) return null;
      const attempt = waitingFor(owner).find((other) => other.label === label);
      if (attempt === undefined) return SAY.signInOver;
      const code = newCode();
      Object.assign(attempt, { state: "code_sent", code, problem: null });
      return codeText(code.digits);
    },

    holdsCode,

    giveBack: (seatId) => giveBack(seatId),

    async close() {
      if (closing.signal.aborted) return;
      closing.abort();
      clearInterval(sweeper);
      const patience = setTimeout(() => closed.abort(), SEAT_GRACE_MS);
      while (queues.size + leaving.size > 0) await Promise.all([...queues.values(), ...leaving.values()]);
      clearTimeout(patience);
    },
  };
}
