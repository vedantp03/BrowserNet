import { BROWSERNET_USER_AGENT } from "@browsernet/contracts";
import { z } from "zod";

export const SHOP_URL = "https://mcp.shop.com/";
const PROTOCOL_VERSION = "2026-07-28";
const TIMEOUT_MS = 25_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const READ_ATTEMPTS = 3;
const RETRY_FIRST_MS = 400;
/** A shorter pause than this is waited out inside the call. A longer one is reported. */
const PATIENCE_MS = 5_000;

/** Tools that change nothing, which are the only ones that may be sent again. */
const READS = new Set(["search_catalog", "get_product", "get_checkout", "get_account", "search_orders"]);
export type ShopTool = "search_catalog" | "get_product" | "create_checkout" | "update_checkout" | "get_checkout" | "get_account" | "search_orders";

const MessageSchema = z.object({
  type: z.string(),
  code: z.string().optional().catch(undefined),
  content: z.string().optional().catch(undefined),
  content_type: z.string().optional().catch(undefined),
  severity: z.string().optional().catch(undefined),
  url: z.string().optional().catch(undefined),
});
export type ShopMessage = z.infer<typeof MessageSchema>;
export const MessagesSchema = z.array(MessageSchema).nullish().transform((messages) => messages ?? []);

export type ShopErrorKind =
  /** Shop does not accept the token. The tool did not run. */
  | "unauthorized"
  | "rate_limited"
  /** The catalog, the store or Shop answered, and the answer is no. `messages` say why. */
  | "refused"
  /** No usable answer. A write may or may not have happened. */
  | "unavailable";

/** Messages are fixed text: what Shop sends back can hold checkout keys and addresses. */
export class ShopError extends Error {
  readonly kind: ShopErrorKind;
  readonly messages: ShopMessage[];
  readonly retryAfterMs: number | null;

  constructor(kind: ShopErrorKind, message: string, details: { messages?: ShopMessage[]; retryAfterMs?: number | null } = {}) {
    super(message);
    this.name = "ShopError";
    this.kind = kind;
    this.messages = details.messages ?? [];
    this.retryAfterMs = details.retryAfterMs ?? null;
  }

  has(code: string): boolean {
    return this.messages.some((message) => message.code === code);
  }
}

export interface ShopCall {
  signal: AbortSignal;
  /** The shopper's access token. Without one, the call runs signed out. */
  token?: string | undefined;
}

export interface ShopClient {
  /** The tool's `structuredContent`. Throws ShopError, or the signal's reason once that aborts. */
  call(tool: ShopTool, args: Record<string, unknown>, options: ShopCall): Promise<unknown>;
}

const AnswerSchema = z.object({
  result: z.object({
    isError: z.boolean().optional(),
    structuredContent: z.unknown().optional(),
    _meta: z
      .object({ "com.shopify/error": z.object({ code: z.string(), retry_after: z.number().optional().catch(undefined) }).optional().catch(undefined) })
      .optional()
      .catch(undefined),
  }),
});
const RefusedDocumentSchema = z.object({ ucp: z.object({ status: z.literal("error") }), messages: MessagesSchema });

/** What a store that did not answer Shop looks like. Shop says that nothing ran, so for a read it is worth another try. */
const STORE_SILENT = "upstream_error";
/** Codes that say the tool did not run or that repeating it cannot help. The rest leaves open what happened. */
const NOTHING_RAN = new Set([STORE_SILENT, "upstream_rejected", "upstream_input_required", "discovery_failed", "delegation_denied", "sign_in_required"]);

export function createShopClient(options: { fetch?: typeof fetch; url?: string; clock?: () => number } = {}): ShopClient {
  const send = options.fetch ?? fetch;
  const url = options.url ?? SHOP_URL;
  const clock = options.clock ?? Date.now;
  /** Shop asks not to repeat a limited call before its time, no matter who wants it next. */
  const limitedUntil = new Map<ShopTool, number>();

  async function once(tool: ShopTool, args: Record<string, unknown>, { signal, token }: ShopCall): Promise<unknown> {
    const limited = (limitedUntil.get(tool) ?? 0) - clock();
    if (limited > 0) throw new ShopError("rate_limited", "Shop limits how often BrowserNet may ask", { retryAfterMs: limited });

    let status: number;
    let body: unknown;
    let retryAfter: number | undefined;
    try {
      const response = await send(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "user-agent": BROWSERNET_USER_AGENT,
          "mcp-protocol-version": PROTOCOL_VERSION,
          "mcp-method": "tools/call",
          "mcp-name": tool,
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: tool,
            arguments: args,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
              "io.modelcontextprotocol/clientInfo": { name: "browsernet", version: "0.1.0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });
      status = response.status;
      const seconds = response.headers.get("retry-after");
      retryAfter = seconds !== null && /^\d{1,6}$/.test(seconds) ? Number(seconds) : undefined;
      body = await readJson(response);
    } catch {
      // The error can quote the request, and with it a token, a checkout key or an address.
      signal.throwIfAborted();
      throw new ShopError("unavailable", "Shop did not answer");
    }

    if (status === 401) throw new ShopError("unauthorized", "Shop does not accept the sign-in");
    if (status === 403) throw new ShopError("refused", "Shop does not allow this call");
    if (status === 429) throw limit(tool, retryAfter);
    if (status >= 400 && status < 500) throw new ShopError("refused", "Shop could not use the request");
    const answer = AnswerSchema.safeParse(body);
    if (status !== 200 || !answer.success) throw new ShopError("unavailable", "Shop gave no usable answer");

    const { isError, structuredContent, _meta } = answer.data.result;
    const refused = RefusedDocumentSchema.safeParse(structuredContent);
    if (refused.success) throw new ShopError("refused", "Shop refused the call", { messages: refused.data.messages });
    if (isError !== true && structuredContent !== undefined) return structuredContent;
    const error = _meta?.["com.shopify/error"];
    if (error?.code === "rate_limited") throw limit(tool, error.retry_after);
    if (error?.code === "sign_in_required") throw new ShopError("unauthorized", "Shop wants the owner to sign in");
    if (error !== undefined && NOTHING_RAN.has(error.code) && !(error.code === STORE_SILENT && READS.has(tool))) {
      throw new ShopError("refused", "Shop refused the call", { messages: [{ type: "error", code: error.code, content: undefined, content_type: undefined, severity: undefined, url: undefined }] });
    }
    throw new ShopError("unavailable", "Shop could not get an answer");
  }

  function limit(tool: ShopTool, seconds: number | undefined): ShopError {
    const retryAfterMs = Math.min(Math.max(seconds ?? 30, 1), 3_600) * 1_000;
    limitedUntil.set(tool, clock() + retryAfterMs);
    return new ShopError("rate_limited", "Shop limits how often BrowserNet may ask", { retryAfterMs });
  }

  return {
    async call(tool, args, call) {
      for (let attempt = 1; ; attempt++) {
        try {
          return await once(tool, args, call);
        } catch (error) {
          if (!(error instanceof ShopError) || !READS.has(tool) || attempt === READ_ATTEMPTS) throw error;
          const pause = error.kind === "unavailable" ? RETRY_FIRST_MS * 2 ** (attempt - 1) : error.kind === "rate_limited" ? error.retryAfterMs : null;
          if (pause === null || pause > PATIENCE_MS) throw error;
          await wait(pause, call.signal);
        }
      }
    },
  };
}

/** Rejects with the signal's reason when that aborts. */
export async function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Null for a body that is empty or not JSON, as for a refused token. */
async function readJson(response: Response): Promise<unknown> {
  const text = await readText(response);
  const isStream = (response.headers.get("content-type") ?? "").startsWith("text/event-stream");
  // A stream carries the answer as its last message.
  const json = isStream ? (text.split(/\r?\n\r?\n/).filter((event) => /^data:/m.test(event)).at(-1) ?? "").replace(/^(?!data:).*$/gm, "").replace(/^data: ?/gm, "") : text;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

async function readText(response: Response): Promise<string> {
  if (response.body === null) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new Error("the answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
