import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BROWSERNET_USER_AGENT } from "@browsernet/contracts";

export type LostReason =
  | "aborted"
  | "timeout"
  | "network"
  | "server_error"
  | "redirect"
  | "content_type"
  | "too_large"
  | "malformed";

/**
 * `lost` means that nothing usable came back, so the server may or may not have acted on the request.
 * A 4xx is an answer even when its body cannot be read, and then `body` is undefined.
 */
export type HttpResult = { kind: "answer"; status: number; body: unknown } | { kind: "lost"; reason: LostReason };

export interface HttpRequest {
  method: "GET" | "POST" | "PUT";
  url: string;
  signal: AbortSignal;
  timeoutMs: number;
  /** Already serialized, so that a replay is byte for byte the same. */
  body?: string;
  idempotencyKey?: string;
  /** How many redirects to follow, on the same origin only. Never set for a request with a body. */
  sameOriginRedirects?: number;
  /** For requests that carry a card: any redirect fails inside fetch before anything is sent again. */
  forbidRedirects?: boolean;
  /** For Complete Checkout, which only the replay rule may repeat, even when it never left this machine. */
  sendOnce?: boolean;
}

export type HttpClient = (request: HttpRequest) => Promise<HttpResult>;

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_CONNECT_RETRIES = 3;

/**
 * Node gives an address about 250 ms to accept a connection before it tries the host's next one, so a busy
 * machine or a slow network can fail them all. This error means that no connection was ever made. The
 * server has received nothing, not even part of a card, and the request can safely be tried again.
 */
const NeverConnectedSchema = z.object({
  cause: z.object({
    code: z.literal("ETIMEDOUT"),
    errors: z.array(z.object({ syscall: z.literal("connect") })).min(1),
  }),
});
const JSON_TYPE = /^application\/(?:json|[a-z0-9.+-]+\+json)\s*(?:;|$)/i;

export function createHttpClient(options: { fetch: typeof fetch; agentProfile: string }): HttpClient {
  async function send(request: HttpRequest, signal: AbortSignal, redirectsLeft: number): Promise<HttpResult> {
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": BROWSERNET_USER_AGENT,
      "ucp-agent": `profile="${options.agentProfile}"`,
      "request-id": randomUUID(),
    };
    if (request.body !== undefined) headers["content-type"] = "application/json";
    if (request.idempotencyKey !== undefined) headers["idempotency-key"] = request.idempotencyKey;

    const response = await options.fetch(request.url, {
      method: request.method,
      headers,
      redirect: request.forbidRedirects ? "error" : "manual",
      signal,
      ...(request.body === undefined ? {} : { body: request.body }),
    });

    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      const location = response.headers.get("location");
      await discard(response);
      if (redirectsLeft < 1 || location === null || !URL.canParse(location, request.url)) return { kind: "lost", reason: "redirect" };
      const target = new URL(location, request.url);
      if (target.origin !== new URL(request.url).origin) return { kind: "lost", reason: "redirect" };
      return send({ ...request, url: target.href }, signal, redirectsLeft - 1);
    }
    if (response.status >= 500) {
      await discard(response);
      return { kind: "lost", reason: "server_error" };
    }

    const isRefusal = response.status >= 400;
    if (!JSON_TYPE.test(response.headers.get("content-type") ?? "")) {
      await discard(response);
      return isRefusal ? { kind: "answer", status: response.status, body: undefined } : { kind: "lost", reason: "content_type" };
    }
    const bytes = await readLimited(response, signal);
    if (bytes === null) return isRefusal ? { kind: "answer", status: response.status, body: undefined } : { kind: "lost", reason: "too_large" };
    try {
      const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      return { kind: "answer", status: response.status, body };
    } catch {
      return isRefusal ? { kind: "answer", status: response.status, body: undefined } : { kind: "lost", reason: "malformed" };
    }
  }

  return async (request) => {
    if (request.signal.aborted) return { kind: "lost", reason: "aborted" };
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), request.timeoutMs);
    const signal = AbortSignal.any([request.signal, timeout.signal]);
    try {
      for (let retriesLeft = request.sendOnce ? 0 : MAX_CONNECT_RETRIES; ; retriesLeft -= 1) {
        try {
          return await send(request, signal, request.sameOriginRedirects ?? 0);
        } catch (error) {
          // The error goes no further than this: its cause chain can quote the request, which may hold a card.
          if (request.signal.aborted) return { kind: "lost", reason: "aborted" };
          if (timeout.signal.aborted) return { kind: "lost", reason: "timeout" };
          if (retriesLeft === 0 || !NeverConnectedSchema.safeParse(error).success) return { kind: "lost", reason: "network" };
        }
      }
    } finally {
      clearTimeout(timer);
    }
  };
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/** Node's `fetch` can forget its signal once the headers are there, so the reading watches it too. */
async function readLimited(response: Response, signal: AbortSignal): Promise<Uint8Array | null> {
  if (Number(response.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    await discard(response);
    return null;
  }
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const stop = (): void => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  signal.throwIfAborted();
  return Buffer.concat(chunks);
}

/** Resolves early, without throwing, when the signal aborts. Callers check the signal themselves. */
export async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}
