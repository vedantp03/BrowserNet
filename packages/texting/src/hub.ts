import { z } from "zod";
import { PhoneError, type PhoneEvent, type PhoneItem, type PhoneService, readOwner } from "./phone.ts";

/**
 * One connection to the service for everybody. The service reports what happens in the whole project in one
 * stream, and each owner's line only gets what is theirs.
 */
export interface PhoneHub {
  /** The service as this owner's line sees it. Takes the owner as `readOwner` returns them. */
  serviceFor(owner: string): PhoneService;
  /** The last thing that came in. A line that starts from here gets everything after it. */
  latest(): number;
  /** Since when nothing has come in, or null while the connection stands. */
  cutOffSince(): number | null;
  /** Lets go of what still waits for somebody who has no line any more. */
  forget(owner: string): void;
  close(): Promise<void>;
}

export interface PhoneHubOptions {
  service: PhoneService;
  store: { load(): Promise<unknown>; save(value: unknown): Promise<void> };
  /** Whether somebody has a line. Their texts wait for it, also while it is not open yet. */
  hasLine: (owner: string) => boolean;
  /** Gets the texts of everybody else, and what the service could not deliver. It may be told the same thing twice. */
  onOther: (event: Extract<PhoneEvent, { kind: "text" | "undelivered" }>) => Promise<void>;
  clock?: () => number;
  /** The first wait after a problem. It doubles up to a minute. */
  retryMs?: number;
  report?: (context: string, error: unknown) => void;
}

const StateSchema = z.object({ account: z.string(), cursor: z.number().int().min(0) });

const MAX_RETRY_MS = 60_000;
const STEADY_MS = 60_000;
/** Failed attempts in a row until whoever runs BrowserNet hears of it. A connection may well break now and then. */
const REPORTED_ATTEMPT = 3;
/** For one line. The oldest make room, because after a restart they are the ones that were dealt with before. */
const MAX_WAITING = 200;
/** For somebody whose line does not open. Until then, a restart has to begin before their first text, for everybody. */
const MAX_WAITING_MS = 24 * 60 * 60_000;

interface Waiting extends PhoneItem {
  since: number;
}

interface Line {
  waiting: Waiting[];
  /** The one that is being dealt with. It stays in the list until that is done. */
  current: Waiting | null;
  /** The line had dealt with everything up to here before a restart. It comes again when somebody else had not. */
  known: number;
  /** Set while the line listens. */
  wake: (() => void) | null;
}

const defaultReport = (context: string, error: unknown): void => console.error(`[browsernet/texting] ${context}: ${error instanceof PhoneError ? error.message : error instanceof Error ? error.name : "unknown error"}`);

export async function openPhoneHub({ service, store, hasLine, onOther, clock = Date.now, retryMs = 1_000, report = defaultReport }: PhoneHubOptions): Promise<PhoneHub> {
  const saved = StateSchema.safeParse(await store.load()).data;
  const closing = new AbortController();
  const lines = new Map<string, Line>();
  /** What has come in and is not dealt with yet, with how many still have to. The stream starts again before the first of these. */
  const open = new Map<number, number>();
  let seen = saved?.account === service.account ? saved.cursor : 0;
  let isLive = false;
  let cutOffSince: number | null = clock();
  let problem: unknown = null;
  let last: Promise<void> = Promise.resolve();

  const position = (): number => Math.min(seen, ...[...open.keys()].map((cursor) => cursor - 1));

  function save(): void {
    last = last.then(() => store.save({ account: service.account, cursor: position() })).catch((error: unknown) => report("could not save the state of the connection", error));
  }

  function settle(cursor: number): void {
    const left = (open.get(cursor) ?? 1) - 1;
    if (left > 0) return void open.set(cursor, left);
    open.delete(cursor);
    save();
  }

  function lineOf(owner: string): Line {
    const line = lines.get(owner) ?? { waiting: [], current: null, known: 0, wake: null };
    lines.set(owner, line);
    return line;
  }

  function put(owner: string, item: PhoneItem): void {
    const line = lineOf(owner);
    if (item.cursor <= line.known) return settle(item.cursor);
    line.waiting.push({ ...item, since: clock() });
    if (line.waiting.length > MAX_WAITING) leaveOut(line, "too many were waiting", (_, index) => index === 0);
    line.wake?.();
  }

  function leaveOut(line: Line, why: string, isOut: (item: Waiting, index: number) => boolean): void {
    const out = line.waiting.filter((item) => item !== line.current).filter(isOut);
    if (out.length === 0) return;
    line.waiting = line.waiting.filter((item) => !out.includes(item));
    report(`left out ${out.length === 1 ? "a text" : `${out.length} texts`}, because ${why}`, new PhoneError("Somebody did not get an answer."));
    for (const { cursor } of out) settle(cursor);
  }

  const wakeAll = (): void => {
    for (const { wake } of lines.values()) wake?.();
  };

  /** Only sorts what comes in. What it means can take long to deal with, and nobody waits for somebody else's. */
  async function handle({ cursor, event }: PhoneItem): Promise<void> {
    seen = Math.max(seen, cursor);
    for (const line of lines.values()) leaveOut(line, "nobody dealt with it for a day", ({ since }) => clock() - since > MAX_WAITING_MS);
    if (!isLive) {
      isLive = true;
      cutOffSince = null;
      problem = null;
      wakeAll();
    }
    if (event === null || event.kind === "cut_off") return save();
    if (event.kind === "unreadable") {
      report("could not read something from the phones", event.error);
      return save();
    }
    const owner = event.kind === "text" ? (readOwner(event.from) ?? event.from) : null;
    if (owner !== null && hasLine(owner)) {
      open.set(cursor, 1);
      return put(owner, { cursor, event });
    }
    // Only those who are there now have sent anything that could have failed.
    const listeners = owner === null ? [...lines].filter(([, { wake }]) => wake !== null) : [];
    open.set(cursor, listeners.length + 1);
    for (const [listener] of listeners) put(listener, { cursor, event });
    void onOther(event)
      .catch((error: unknown) => report("could not deal with a text", error))
      .then(() => settle(cursor));
  }

  async function run(): Promise<void> {
    let attempt = 0;
    while (!closing.signal.aborted) {
      const since = clock();
      let why: unknown = new PhoneError("The connection for texts was cut off.");
      try {
        await service.listen(seen, handle, closing.signal);
      } catch (error) {
        why = error;
      }
      if (closing.signal.aborted) return;
      isLive = false;
      cutOffSince ??= clock();
      problem = why;
      wakeAll();
      if (clock() - since > STEADY_MS) attempt = 0;
      if (attempt === REPORTED_ATTEMPT) report("nobody's texts get through. This goes on trying", why);
      const wanted = problem instanceof PhoneError ? (problem.retryAfterMs ?? 0) : 0;
      await pause(Math.max(wanted, Math.min(retryMs * 2 ** attempt, MAX_RETRY_MS)));
      attempt += 1;
    }
  }

  function pause(ms: number): Promise<void> {
    if (closing.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        closing.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      closing.signal.addEventListener("abort", done, { once: true });
    });
  }

  async function listen(owner: string, from: number, handleItem: (item: PhoneItem) => Promise<void>, signal: AbortSignal): Promise<void> {
    const line = lineOf(owner);
    line.known = from;
    const known = line.waiting.filter(({ cursor }) => cursor <= from);
    line.waiting = line.waiting.filter(({ cursor }) => cursor > from);
    for (const { cursor } of known) settle(cursor);
    /** What the line was told last about the connection. */
    let told: { isLive: boolean; problem: unknown } = { isLive: false, problem: null };
    let cursor = from;
    const onAbort = (): void => line.wake?.();
    signal.addEventListener("abort", onAbort);
    try {
      while (!signal.aborted) {
        const changed = new Promise<void>((resolve) => (line.wake = resolve));
        if (told.isLive !== isLive || (!isLive && problem !== null && told.problem !== problem)) {
          told = { isLive, problem };
          if (isLive) cursor = Math.max(cursor, from === 0 ? position() : from);
          await handleItem({ cursor, event: isLive ? null : { kind: "cut_off", error: problem } });
        }
        const [next] = line.waiting;
        if (next === undefined) {
          await changed;
          continue;
        }
        line.current = next;
        await handleItem(next);
        cursor = next.cursor;
        line.waiting = line.waiting.filter((item) => item !== next);
        line.current = null;
        settle(next.cursor);
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      line.wake = null;
      line.current = null;
    }
  }

  const running = run();
  return {
    latest: () => seen,
    cutOffSince: () => cutOffSince,
    forget(owner) {
      const waiting = lines.get(owner)?.waiting ?? [];
      lines.delete(owner);
      for (const { cursor } of waiting) settle(cursor);
    },
    serviceFor: (owner) => ({ ...service, listen: (cursor, handleItem, signal) => listen(owner, cursor, handleItem, signal) }),
    async close() {
      closing.abort();
      await running;
      await last;
    },
  };
}
