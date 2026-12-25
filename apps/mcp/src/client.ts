import {
  fetchWhole,
  type Product,
  type ProductLookup,
  type ProductPage,
  ProductPageSchema,
  ProductSchema,
  type ProductSearch,
  type Purchase,
  type PurchaseRequest,
  PurchaseSchema,
  type PurchaseState,
  type Receipt,
  ReceiptSchema,
  type TextAnswer,
  TextAnswerResultSchema,
  type TextEvents,
  type TextEventsAnswer,
  TextEventsAnswerSchema,
  type TextWait,
  type TextWaitResult,
  TextWaitResultSchema,
} from "@browsernet/contracts";
import { z } from "zod";

const ErrorBodySchema = z.object({ error: z.object({ code: z.string().max(80), message: z.string().max(1000) }) });

const REQUEST_TIMEOUT_MS = 15_000;
/** The catalog behind the API can be slow, and MCP clients commonly give up on a call after 60 seconds. */
const SEARCH_TIMEOUT_MS = 45_000;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The API answered with an error, so it is known what happened to the call. */
export class ApiRejection extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiRejection";
    this.status = status;
    this.code = code;
  }
}

/** No usable answer arrived. The call may or may not have taken effect. */
export class ApiUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiUnavailable";
  }
}

export interface ApiClient {
  search(search: ProductSearch, signal: AbortSignal): Promise<ProductPage>;
  lookup(lookup: ProductLookup, signal: AbortSignal): Promise<Product>;
  request(request: PurchaseRequest, idempotencyKey: string, signal: AbortSignal): Promise<Purchase>;
  /** The agent's own purchases, newest first. */
  list(limit: number, signal: AbortSignal): Promise<Purchase[]>;
  get(id: string, signal: AbortSignal): Promise<Purchase>;
  wait(id: string, whileIn: PurchaseState[], waitMs: number, signal: AbortSignal): Promise<Purchase>;
  receipt(id: string, signal: AbortSignal): Promise<Receipt>;
  cancel(id: string, signal: AbortSignal): Promise<Purchase>;
  /** What the owner texts, for the one agent that they want to answer. */
  nextText(wait: TextWait, signal: AbortSignal): Promise<TextWaitResult>;
  /** False when nobody waits for the answer any more. */
  answerText(id: string, answer: TextAnswer, signal: AbortSignal): Promise<boolean>;
  /** Has BrowserNet tell this address about every text from now on. */
  sendEvents(events: TextEvents, signal: AbortSignal): Promise<TextEventsAnswer>;
  endEvents(url: string, signal: AbortSignal): Promise<void>;
}

/** The agent key goes to this address on every call, so it has to be this machine or an https origin. */
function parseApiUrl(apiUrl: string): URL {
  if (!URL.canParse(apiUrl)) throw new Error("apiUrl is not a valid URL");
  const url = new URL(apiUrl);
  const trusted = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  if (!trusted || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("apiUrl must be a plain origin: https, or http on localhost");
  }
  return url;
}

export function createApiClient(options: { apiUrl: string; agentKey: string }): ApiClient {
  const base = parseApiUrl(options.apiUrl);
  if (!/^[\x21-\x7e]+$/.test(options.agentKey)) throw new Error("agentKey must be a non-empty string of visible ASCII characters");

  async function call<S extends z.ZodType>(
    schema: S,
    path: string,
    init: { method: "GET" | "POST"; body?: unknown; headers?: Record<string, string>; signal: AbortSignal; timeoutMs?: number },
  ): Promise<z.output<S>> {
    let status: number;
    let ok: boolean;
    let text: string;
    try {
      const response = await fetchWhole(new URL(path, base), {
        method: init.method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${options.agentKey}`,
          ...(init.body !== undefined && { "content-type": "application/json" }),
          ...init.headers,
        },
        body: init.body === undefined ? null : JSON.stringify(init.body),
        redirect: "error",
        signal: init.signal,
        timeoutMs: init.timeoutMs ?? REQUEST_TIMEOUT_MS,
      });
      ({ status, ok } = response);
      text = response.body.toString("utf8");
    } catch {
      throw new ApiUnavailable("BrowserNet did not answer");
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ApiUnavailable(`BrowserNet sent an unreadable answer with HTTP status ${status}`);
    }
    if (!ok) {
      const parsed = ErrorBodySchema.safeParse(body);
      // A 5xx says nothing about whether the work was done before it went wrong, except where the catalog itself said so.
      if (parsed.success && parsed.data.error.code === "UNAVAILABLE") throw new ApiRejection(status, "UNAVAILABLE", parsed.data.error.message);
      if (status >= 500 || !parsed.success) throw new ApiUnavailable(`BrowserNet answered with HTTP status ${status}`);
      throw new ApiRejection(status, parsed.data.error.code, parsed.data.error.message);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new ApiUnavailable("BrowserNet sent an answer in an unexpected shape");
    return parsed.data;
  }

  const purchasePath = (id: string, rest = "") => `/v1/purchases/${encodeURIComponent(id)}${rest}`;

  return {
    search: (search, signal) => call(ProductPageSchema, "/v1/products/search", { method: "POST", body: search, signal, timeoutMs: SEARCH_TIMEOUT_MS }),
    lookup: (lookup, signal) => call(ProductSchema, "/v1/products/lookup", { method: "POST", body: lookup, signal, timeoutMs: SEARCH_TIMEOUT_MS }),
    request: (request, idempotencyKey, signal) =>
      call(PurchaseSchema, "/v1/purchases", { method: "POST", body: request, headers: { "idempotency-key": idempotencyKey }, signal }),
    list: (limit, signal) => call(z.array(PurchaseSchema), `/v1/purchases?limit=${limit}`, { method: "GET", signal }),
    get: (id, signal) => call(PurchaseSchema, purchasePath(id), { method: "GET", signal }),
    wait: (id, whileIn, waitMs, signal) =>
      call(PurchaseSchema, purchasePath(id, `?wait_ms=${waitMs}&while=${whileIn.join(",")}`), {
        method: "GET",
        signal,
        timeoutMs: waitMs + REQUEST_TIMEOUT_MS,
      }),
    receipt: (id, signal) => call(ReceiptSchema, purchasePath(id, "/receipt"), { method: "GET", signal }),
    cancel: (id, signal) => call(PurchaseSchema, purchasePath(id, "/cancel"), { method: "POST", signal }),
    nextText: (wait, signal) => call(TextWaitResultSchema, "/v1/texts/turns/next", { method: "POST", body: wait, signal, timeoutMs: wait.waitMs + REQUEST_TIMEOUT_MS }),
    answerText: async (id, answer, signal) => (await call(TextAnswerResultSchema, `/v1/texts/turns/${encodeURIComponent(id)}/answer`, { method: "POST", body: answer, signal })).isDelivered,
    // It asks the address first whether it wants that, which can take ten seconds.
    sendEvents: (events, signal) => call(TextEventsAnswerSchema, "/v1/texts/events", { method: "POST", body: events, signal, timeoutMs: 2 * REQUEST_TIMEOUT_MS }),
    endEvents: async (url, signal) => void (await call(z.object({}), "/v1/texts/events/end", { method: "POST", body: { url }, signal })),
  };
}
