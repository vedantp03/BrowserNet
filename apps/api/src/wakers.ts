import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { type ClaudeTask, ClaudeTaskSchema, fetchWhole, type SignInOrigin, type TextEvents, type TextEventsAnswer, TextEventsSchema, type WakeableApp, type WakeTrouble } from "@browsernet/contracts";
import { HelperError } from "@browsernet/texting";
import { z } from "zod";
import { createPostToPublic, type PostToPublic } from "./public-post.ts";

/** By where a sign-in goes, which is all that an app cannot make up. */
const APPS = new Map<string, WakeableApp>([["claude.ai", "claude"], ["claude.com", "claude"], ["chatgpt.com", "chatgpt"]]);
export const wakeableApp = ({ returnsTo, local }: SignInOrigin): WakeableApp | null => (local ? null : (APPS.get(returnsTo) ?? null));

/** What the app is told, and nothing more: the text itself only goes to the agent when it comes for it with its own credentials. */
export const TEXT_EVENT = "text.received";

const DAY_MS = 86_400_000;
const LIFETIME_MS = DAY_MS;
const MIN_LIFETIME_MS = 3_600_000;
const MAX_LIFETIME_MS = 7 * DAY_MS;
/** With a new secret, the app may still check with the old one for a moment. */
const OLD_SECRET_MS = 10 * 60_000;
const MAX_SUBSCRIPTIONS = 3;
/** Asking an address whether it wants to hear from BrowserNet is itself a message to somebody who may not. */
const MAX_VERIFIED = 12;
const VERIFIED_WITHIN_MS = 3_600_000;
const VERIFY_TIMEOUT_MS = 10_000;
const DELIVERY_TIMEOUT_MS = 10_000;
const RETRY_AFTER_MS = [1_000, 4_000];
const START_TIMEOUT_MS = 20_000;
const MAX_START_BYTES = 64 * 1024;
const ANTHROPIC_VERSION = "2026-10-21";

const TimeSchema = z.iso.datetime();
const SecretSchema = TextEventsSchema.shape.secret;
const SubscriptionSchema = z.object({ url: z.string(), secret: SecretSchema, until: TimeSchema, before: z.object({ secret: SecretSchema, until: TimeSchema }).nullable() });
type Subscription = z.infer<typeof SubscriptionSchema>;

export const WakerSchema = z.object({ task: ClaudeTaskSchema.nullable().default(null), subscriptions: z.array(SubscriptionSchema).default([]) });
export type Waker = z.infer<typeof WakerSchema>;
const NONE: Waker = { task: null, subscriptions: [] };

/** What the owner reads in a text. */
const TROUBLE: Record<WakeTrouble, string> = {
  refused: "Claude did not let BrowserNet start its task. BrowserNet's Texts page shows how to set it up again.",
  limit: "Claude has reached its limit for this hour.",
  failed: "Claude could not start its task just now.",
  not_told: "Its app could not be told about your text. BrowserNet's Texts page shows how to start it again.",
  silent: "It was woken, but has not come for your text. BrowserNet's Texts page shows what it needs.",
};
/** What the owner reads where they have just entered the address and the token. */
const NOT_SAVED = {
  refused: "Claude did not accept these. Copy the link to the task again, and make a new token in its API trigger. A task that is paused has to be turned on first.",
  limit: "Claude has reached its limit for this hour, so BrowserNet could not try this. Try again later.",
  failed: "Claude could not start the task just now. Try again in a moment.",
} as const;

export class WakeError extends HelperError {
  readonly trouble: WakeTrouble;

  constructor(trouble: WakeTrouble) {
    super(TROUBLE[trouble], { isAway: true });
    this.trouble = trouble;
  }
}

export interface Wakers {
  canWake(agentId: string): boolean;
  /** Resolves once its app knows that a text waits. Rejects with a `WakeError`. */
  wake(agentId: string, textId: string, signal: AbortSignal): Promise<void>;
  /** Starts the task once, because only that shows whether it works. */
  setTask(agentId: string, task: ClaudeTask): Promise<{ problem: string | null }>;
  subscribe(agentId: string, events: TextEvents): Promise<TextEventsAnswer>;
  unsubscribe(agentId: string, url: string): Promise<void>;
}

export interface WakersOptions {
  read(agentId: string): Waker | undefined;
  /** Resolves once it is saved. */
  write(agentId: string, update: (now: Waker) => Waker): Promise<void>;
  /** Whether the owner wants this agent to answer. */
  isChosen(agentId: string): boolean;
  /** Called when an agent that could not be woken before can be from now on. */
  onAwake?: (agentId: string) => void;
  send?: typeof fetch;
  post?: PostToPublic;
  clock?: () => number;
}

function signature(secret: string, id: string, seconds: number, body: string): string {
  return `v1,${createHmac("sha256", Buffer.from(secret.slice("whsec_".length), "base64")).update(`${id}.${seconds}.${body}`).digest("base64")}`;
}

function isSame(a: string, b: string): boolean {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

const subscriptionId = (agentId: string, url: string): string => `sub_${createHash("sha256").update(JSON.stringify([agentId, TEXT_EVENT, url])).digest("base64url").slice(0, 32)}`;

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}

/**
 * An agent in a chat app only works while somebody talks to it. These are the two ways to have such an app
 * start it when the owner texts: a task in Claude with an address of its own, and MCP Events, which ChatGPT
 * asks for by itself.
 */
export function createWakers({ read, write, isChosen, onAwake = () => undefined, send, post = createPostToPublic(), clock = Date.now }: WakersOptions): Wakers {
  /** When each agent last had an address asked. */
  const verifiedAt = new Map<string, number[]>();
  const iso = (ms: number): string => new Date(ms).toISOString();
  const live = ({ subscriptions }: Waker): Subscription[] => subscriptions.filter(({ until }) => Date.parse(until) > clock());
  function canWake(agentId: string): boolean {
    const waker = read(agentId);
    return waker !== undefined && (waker.task !== null || live(waker).length > 0);
  }

  async function save(agentId: string, update: (now: Waker) => Waker): Promise<void> {
    const couldBefore = canWake(agentId);
    await write(agentId, update);
    if (!couldBefore && canWake(agentId)) onAwake(agentId);
  }

  /** Every start makes a new session, and a second one hears that the text is taken and stops. So it is safe to try again. */
  async function start({ address, token }: ClaudeTask, textId: string | null, signal: AbortSignal): Promise<keyof typeof NOT_SAVED | null> {
    const body = JSON.stringify({ text: textId === null ? "BrowserNet tries whether this task works. No text is waiting yet." : `A text is waiting. text_id: ${textId}` });
    for (let attempt = 0; ; attempt += 1) {
      const status = await fetchWhole(address, { method: "POST", redirect: "error", headers: { authorization: `Bearer ${token}`, "anthropic-version": ANTHROPIC_VERSION, "content-type": "application/json" }, body, timeoutMs: START_TIMEOUT_MS, maxBytes: MAX_START_BYTES, signal }, send).then(
        (answer) => answer.status,
        () => 0,
      );
      signal.throwIfAborted();
      if (status === 200) return null;
      if (status === 429) return "limit";
      if (status >= 400 && status < 500) return "refused";
      if (attempt > 0) return "failed";
      await pause(2_000, signal);
    }
  }

  function headers({ secret, before }: Pick<Subscription, "secret" | "before">, agentId: string, url: string, id: string, body: string): Record<string, string> {
    const seconds = Math.floor(clock() / 1_000);
    const secrets = [secret, ...(before !== null && Date.parse(before.until) > clock() ? [before.secret] : [])];
    return {
      "webhook-id": id,
      "webhook-timestamp": String(seconds),
      "webhook-signature": secrets.map((each) => signature(each, id, seconds, body)).join(" "),
      "x-mcp-subscription-id": subscriptionId(agentId, url),
    };
  }

  /** Whether whoever is at that address wants to hear from BrowserNet. Otherwise an agent could have it write to anybody. */
  async function verify(agentId: string, url: string, secret: string): Promise<"challenge_failed" | "timeout" | null> {
    const challenge = randomBytes(24).toString("base64url");
    const body = JSON.stringify({ type: "verification", challenge });
    const id = `msg_${randomBytes(12).toString("base64url")}`;
    let answer: { status: number; body: string };
    try {
      answer = await post(url, { headers: headers({ secret, before: null }, agentId, url, id, body), body, timeoutMs: VERIFY_TIMEOUT_MS });
    } catch (error) {
      return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "challenge_failed";
    }
    if (answer.status < 200 || answer.status > 299) return "challenge_failed";
    try {
      return isSame(z.object({ challenge: z.string() }).parse(JSON.parse(answer.body)).challenge, challenge) ? null : "challenge_failed";
    } catch {
      return "challenge_failed";
    }
  }

  /** One address after the other, because each that hears of the text starts an agent. The newest is the likeliest to be there. */
  async function tell(agentId: string, textId: string, signal: AbortSignal): Promise<boolean> {
    const id = `evt_${textId}`;
    const body = JSON.stringify({ eventId: id, name: TEXT_EVENT, timestamp: iso(clock()), data: { text_id: textId }, cursor: null });
    const refused = new Set<string>();
    for (const wait of [0, ...RETRY_AFTER_MS]) {
      const left = live(read(agentId) ?? NONE).filter(({ url }) => !refused.has(url));
      if (left.length === 0) return false;
      if (wait > 0) await pause(wait, signal);
      for (const subscription of left.toReversed()) {
        const { url } = subscription;
        const status = await post(url, { headers: headers(subscription, agentId, url, id, body), body, timeoutMs: DELIVERY_TIMEOUT_MS }).then(
          (answer) => answer.status,
          () => 0,
        );
        signal.throwIfAborted();
        if (status >= 200 && status < 300) return true;
        if (status === 410) await unsubscribe(agentId, url);
        if (status === 413) refused.add(url);
      }
    }
    return false;
  }

  /** Whether the agent may have one more address asked now. */
  function mayVerify(agentId: string): boolean {
    const lately = (verifiedAt.get(agentId) ?? []).filter((at) => clock() - at < VERIFIED_WITHIN_MS);
    if (lately.length >= MAX_VERIFIED) return false;
    verifiedAt.set(agentId, [...lately, clock()]);
    return true;
  }

  async function unsubscribe(agentId: string, url: string): Promise<void> {
    if (read(agentId)?.subscriptions.some((subscription) => subscription.url === url) !== true) return;
    await save(agentId, (now) => ({ ...now, subscriptions: now.subscriptions.filter((subscription) => subscription.url !== url) }));
  }

  return {
    canWake,

    async wake(agentId, textId, signal) {
      if (await tell(agentId, textId, signal)) return;
      const { task } = read(agentId) ?? NONE;
      const trouble = task === null ? "not_told" : await start(task, textId, signal);
      if (trouble !== null) throw new WakeError(trouble);
    },

    async setTask(agentId, task) {
      const trouble = await start(task, null, AbortSignal.timeout(2 * START_TIMEOUT_MS + 5_000)).catch(() => "failed" as const);
      if (trouble !== null) return { problem: NOT_SAVED[trouble] };
      await save(agentId, (now) => ({ ...now, task }));
      return { problem: null };
    },

    async subscribe(agentId, { url, secret, ttlMs }) {
      const known = live(read(agentId) ?? NONE);
      const renewed = known.find((subscription) => subscription.url === url);
      if (renewed === undefined) {
        // An app that is told this can tell the owner, and one that waits in vain cannot.
        if (!isChosen(agentId)) return { problem: "not_chosen" };
        if (known.length >= MAX_SUBSCRIPTIONS) return { problem: "too_many" };
      }
      if (renewed?.secret !== secret) {
        if (!mayVerify(agentId)) return { problem: "too_many" };
        const problem = await verify(agentId, url, secret);
        if (problem !== null) return { problem };
      }
      const now = clock();
      const until = iso(now + Math.min(MAX_LIFETIME_MS, Math.max(MIN_LIFETIME_MS, ttlMs === undefined ? LIFETIME_MS : (ttlMs ?? MAX_LIFETIME_MS))));
      await save(agentId, (waker) => {
        const others = live(waker).filter((subscription) => subscription.url !== url);
        const before = renewed === undefined ? null : renewed.secret === secret ? renewed.before : { secret: renewed.secret, until: iso(now + OLD_SECRET_MS) };
        return { ...waker, subscriptions: [...others, { url, secret, until, before }].slice(-MAX_SUBSCRIPTIONS) };
      });
      return { id: subscriptionId(agentId, url), refreshBefore: until };
    },

    unsubscribe,
  };
}
