import { randomUUID } from "node:crypto";
import type { Secret } from "@browsernet/contracts";
import { ApiError, ApiVersionError, EventStreamError, TransportError } from "@photon-ai/api";
import { Photon } from "@photon-ai/api/2026-07-01";
import { z } from "zod";
import { PhoneError, type PhoneEvent, type PhoneSeat, type PhoneService } from "./phone.ts";

/** BrowserNet's own project at Photon. All owners share it. */
export interface PhotonOptions {
  projectId: string;
  /** Needs the permissions project:read, project:write, platforms:read and platforms:write. */
  apiKey: Secret;
  /** Only tests change these. */
  baseUrl?: string;
  gapMs?: number;
}

const REQUEST_TIMEOUT_MS = 20_000;
const TYPING_TIMEOUT_MS = 5_000;
/** Photon passes texts on side by side, so one that follows at once can arrive first. */
const GAP_MS = 2_000;

const PartSchema = z.looseObject({ type: z.string(), format: z.string().optional(), text: z.string().optional() });

/** Tells a text from a person in Messages from everything else that Photon reports. */
const DirectSchema = z.object({
  type: z.literal("message.received"),
  data: z.object({ object: z.object({ platform: z.literal("imessage"), space: z.object({ kind: z.literal("direct") }) }) }),
});

const ReceivedSchema = z.object({
  data: z.object({
    object: z.object({
      id: z.string().min(1),
      content: PartSchema.extend({ parts: z.array(PartSchema).optional() }),
      sentBy: z.object({ handle: z.string().min(1) }),
      receivedBy: z.object({ id: z.string().min(1) }),
      space: z.object({ id: z.string().min(1) }),
      timestamps: z.object({ receivedAt: z.iso.datetime({ offset: true }) }),
      /** An iMessage line takes SMS and RCS too. Messages from before Photon noted this do not say. */
      metadata: z.object({ transport: z.string().optional() }).optional(),
    }),
  }),
});

const FailedSchema = z.object({
  type: z.literal("message.failed"),
  data: z.object({ object: z.object({ id: z.string().min(1), space: z.object({ id: z.string().min(1) }), failure: z.object({ code: z.string() }).optional() }) }),
});

const SentSchema = z.object({ id: z.string().min(1), createdAt: z.iso.datetime({ offset: true }) });

const SeatSchema = z.object({ id: z.string().min(1), handle: z.string(), assignedPhoneNumber: z.string().min(1) });
const SeatPageSchema = z.object({ assignments: z.array(SeatSchema), nextPageToken: z.string().optional() });
const PAGE_SIZE = 200;
const MAX_PAGES = 50;

/** What a person sends when they mean to say something. Reactions, read receipts and the like are left alone. */
const SAYS_SOMETHING = new Set(["text", "attachment", "voice", "sticker", "app", "group"]);
const ABOUT_TEXT = new Set(["INVALID_REQUEST", "VALIDATION_FAILED", "INVALID_CONTENT", "UNSUPPORTED_CONTENT", "MESSAGE_TOO_LONG", "IDEMPOTENCY_KEY_INVALID", "IDEMPOTENCY_KEY_REUSED"]);

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

/** The words alone. A YES in bold is still a YES. */
function wordsOf(format: string | undefined, text: string): string {
  if (format === "xml") return text.replace(/<[^<>]*>/g, "").replace(/&(lt|gt|quot|apos|amp);/g, (whole, name: string) => ENTITIES[name] ?? whole);
  if (format === "markdown") return text.replace(/(\*\*|__|~~|\*|_)(\S(?:.*?\S)?)\1/g, "$2").replace(/\\([\\`*_{}[\]()#+.!~<>-])/g, "$1");
  return text;
}

function eventOf(value: unknown): PhoneEvent | null {
  const failed = FailedSchema.safeParse(value).data?.data.object;
  if (failed !== undefined) return { kind: "undelivered", id: failed.id, spaceId: failed.space.id, reason: `Photon says: ${failed.failure?.code ?? "it failed"}.` };
  if (!DirectSchema.safeParse(value).success) return null;
  const received = ReceivedSchema.safeParse(value);
  if (!received.success) return { kind: "unreadable", error: received.error };
  const { id, content, sentBy, receivedBy, space, timestamps, metadata } = received.data.data.object;
  if (!SAYS_SOMETHING.has(content.type)) return null;
  const texts = [content, ...(content.parts ?? [])].flatMap(({ type, format, text }) => (type === "text" && text !== undefined ? [wordsOf(format, text)] : []));
  return { kind: "text", id, from: sentBy.handle, isForgeable: (metadata?.transport ?? "imessage") !== "imessage", thread: { spaceId: space.id, senderId: receivedBy.id }, text: texts.length === 0 ? null : texts.join("\n"), at: Date.parse(timestamps.receivedAt) };
}

const codeOf = (error: ApiError): string | undefined => z.object({ code: z.string().regex(/^[A-Z_]{1,60}$/) }).safeParse(error.body).data?.code;

/** Why there is no place for the owner. Null when it has nothing to do with them. */
function explainSeat(error: unknown): PhoneError | null {
  if (!(error instanceof ApiError)) return null;
  const code = codeOf(error);
  if (code === "SHARED_LINE_CAP_EXCEEDED") return new PhoneError("BrowserNet's Photon plan has no room for another phone.", { cause: error });
  if (code === "SHARED_LINE_POOL_EXHAUSTED") return new PhoneError("Photon has no free number to text right now. Try again later.", { cause: error });
  if (code === "SHARED_LINE_HANDLE_LIMIT_REACHED") return new PhoneError("Photon cannot take this number, because it is in use for too many other services there. Use another number, or your Apple Account email.", { cause: error });
  if (code === "VALIDATION_FAILED" || code === "INVALID_REQUEST") return new PhoneError("Photon does not accept this number or email. Check that it is right.", { cause: error });
  return null;
}

/** In words that tell the owner what to do. What Photon answers in detail stays out, because it can hold what was sent. */
function explain(error: unknown): unknown {
  if (error instanceof ApiVersionError) return new PhoneError("This version of BrowserNet is too old for Photon. Update it.", { cause: error });
  if (error instanceof ApiError) {
    const code = codeOf(error);
    const seconds = Number(error.headers.get("retry-after") ?? NaN);
    const more = { cause: error, retryAfterMs: Number.isFinite(seconds) ? Math.min(seconds, 3_600) * 1_000 : undefined };
    if (code !== undefined && ABOUT_TEXT.has(code)) return new PhoneError(`Photon did not accept one of my texts (${code}).`, { ...more, isAboutText: true });
    if (code === "SHARED_LINE_NOT_ASSIGNED") return new PhoneError("Photon does not have your number or address any more. Disconnect, then connect again.", more);
    if (code === "SHARED_LINE_INBOUND_REQUIRED") return new PhoneError("Photon needs a text from you first. Text anything to your BrowserNet number.", more);
    if (error.status === 401) return new PhoneError("Photon does not accept BrowserNet's key. Put a new one into .env as PHOTON_API_KEY, then start BrowserNet again.", more);
    if (error.status === 403) return new PhoneError("BrowserNet's Photon key may not do this. It needs the permissions project:read, project:write, platforms:read and platforms:write.", more);
    if (error.status === 404) return new PhoneError("Photon does not know BrowserNet's project. Check PHOTON_PROJECT_ID in .env, then start BrowserNet again.", more);
    return new PhoneError(`Photon has a problem (${code ?? error.status}).`, more);
  }
  if (error instanceof EventStreamError) return new PhoneError("The connection to Photon was cut off.", { cause: error, retryAfterMs: error.kind === "rejected" ? error.retryAfterMs : undefined });
  if (error instanceof TransportError) return new PhoneError("I cannot reach Photon. Check the internet connection.", { cause: error });
  return error;
}

/** Texts in Apple's Messages app, through Photon. They can read every text that goes through them. */
export function createPhotonService({ projectId, apiKey, baseUrl, gapMs = GAP_MS }: PhotonOptions): PhoneService {
  const photon = new Photon({ headers: () => ({ Authorization: `Bearer ${apiKey.reveal()}` }), telemetry: false, timeoutMs: REQUEST_TIMEOUT_MS, ...(baseUrl !== undefined && { baseUrl }) });
  const path = { projectId };

  async function check(signal: AbortSignal): Promise<void> {
    try {
      await photon.projects.get({ path }, { signal });
    } catch (error) {
      throw explain(error);
    }
  }

  /** Null when it is gone again. */
  async function findSeat(owner: string, signal: AbortSignal): Promise<PhoneSeat | null> {
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query = { pageSize: PAGE_SIZE, ...(pageToken !== undefined && { pageToken }) };
      const { assignments, nextPageToken } = SeatPageSchema.parse(await photon.projects.platforms.imessage.assignments.list({ path, query }, { signal }));
      const found = assignments.find(({ handle }) => handle === owner);
      if (found !== undefined) return { id: found.id, number: found.assignedPhoneNumber };
      if (nextPageToken === undefined) break;
      pageToken = nextPageToken;
    }
    return null;
  }

  return {
    account: projectId,
    gapMs,
    check,
    async seat(owner, signal) {
      try {
        const made = SeatSchema.parse(await photon.projects.platforms.imessage.assignments.create({ path, headers: { idempotencyKey: randomUUID() }, body: { handle: owner } }, { signal }));
        return { id: made.id, number: made.assignedPhoneNumber };
      } catch (error) {
        if (!(error instanceof ApiError) || codeOf(error) !== "ASSIGNMENT_EXISTS") throw explainSeat(error) ?? explain(error);
      }
      try {
        return (await findSeat(owner, signal)) ?? { id: null, number: null };
      } catch (error) {
        // The place is there, and only the permission to look is missing.
        if (error instanceof ApiError && error.status === 403) return { id: null, number: null };
        throw explain(error);
      }
    },
    async release(assignmentId, signal) {
      try {
        await photon.projects.platforms.imessage.assignments.release({ path: { ...path, assignmentId } }, { signal });
      } catch (error) {
        if (error instanceof ApiError && codeOf(error) === "ASSIGNMENT_NOT_FOUND") return;
        throw explain(error);
      }
    },
    async listen(cursor, handle, signal) {
      let hasStarted = false;
      async function follow(from: number): Promise<void> {
        for await (const item of photon.events.subscribe({ projectId, startSeq: from, signal })) {
          if (item.kind === "started") {
            hasStarted = true;
            // A cursor that is there already must never be replaced by the one that the service starts with.
            await handle({ cursor: from === 0 ? item.startSeq : from, event: null });
            if (from !== cursor) await handle({ cursor: item.startSeq, event: { kind: "unreadable", error: new PhoneError("Photon no longer has what came in since the last connection, so texts from that time are missing.") } });
          } else await handle({ cursor: item.seq, event: item.kind === "undecodable" ? { kind: "unreadable", error: item.error } : eventOf(item.event) });
        }
      }
      try {
        await follow(cursor).catch((error: unknown) => {
          // Photon only keeps events for a while. Asking for the same place again would go on for ever, and nobody would get an answer.
          const isRefused = error instanceof EventStreamError && error.kind === "rejected" && !error.retryable;
          if (!isRefused || hasStarted || cursor === 0) throw error;
          return follow(0);
        });
      } catch (error) {
        if (signal.aborted) return;
        // A refused connection does not say why. A plain request does.
        if (error instanceof EventStreamError && error.kind === "connectFailed") await check(signal);
        throw explain(error);
      }
    },
    async send({ spaceId, senderId }, text, key, signal) {
      try {
        const answer = SentSchema.parse(await photon.projects.sendMessage({ path, headers: { idempotencyKey: key }, body: { spaceId, senderId, content: { type: "text", format: "plain", text } } }, { signal }));
        return { id: answer.id, at: Date.parse(answer.createdAt) };
      } catch (error) {
        throw explain(error);
      }
    },
    async showTyping({ spaceId, senderId }, signal) {
      await photon.projects.sendMessage({ path, body: { spaceId, senderId, content: { type: "typing", active: true } } }, { signal: AbortSignal.any([signal, AbortSignal.timeout(TYPING_TIMEOUT_MS)]) });
    },
  };
}
