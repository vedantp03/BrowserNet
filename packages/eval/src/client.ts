import {
  AuditEventSchema,
  PurchaseSchema,
  ReceiptSchema,
  type Purchase,
  type PurchaseRequest,
  type PurchaseState,
  type Receipt,
} from "@browsernet/contracts";
import { z } from "zod";
import { findCards } from "./cards.ts";
import { messageOf } from "./message.ts";

export const AuditLogSchema = z.object({ events: z.array(AuditEventSchema), intact: z.boolean() });
export type AuditLog = z.infer<typeof AuditLogSchema>;

const ErrorBodySchema = z.object({ error: z.object({ code: z.string().max(100), message: z.string().max(1000) }) });

/** The API answered, and the answer was a refusal. */
export class ApiRefusal extends Error {
  readonly status: number;

  constructor(what: string, status: number, body: string) {
    const parsed = ErrorBodySchema.safeParse(parseJson(body));
    super(`${what} answered ${status}${parsed.success ? ` ${parsed.data.error.code}: ${parsed.data.error.message}` : ""}`);
    this.name = "ApiRefusal";
    this.status = status;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Longer than the API's longest poll, so that only a stuck server runs into it. */
const REQUEST_TIMEOUT_MS = 40_000;
const LONGEST_POLL_MS = 20_000;

export interface Credentials {
  apiUrl: string;
  ownerToken: string;
  agentKey: string;
}

/** Talks to BrowserNet as the agent and as the owner. Every response is searched for card numbers before it is parsed. */
export function createClient(credentials: Credentials, onCard: (finding: string) => void) {
  async function call(actor: "agent" | "owner", method: "GET" | "POST", path: string, options: { body?: unknown; key?: string } = {}): Promise<unknown> {
    const what = `${method} ${path.replace(/\?.*$/, "")} as ${actor}`;
    const started = performance.now();
    // Without this, a request that ran out of time would not say which one it was.
    const failed = (error: unknown): never => {
      throw new Error(`${what} failed after ${Math.round(performance.now() - started)} ms: ${messageOf(error)}`, { cause: error });
    };
    const response = await fetch(new URL(path, credentials.apiUrl), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${actor === "owner" ? credentials.ownerToken : credentials.agentKey}`,
        ...(options.key !== undefined && { "idempotency-key": options.key }),
        ...(options.body !== undefined && { "content-type": "application/json" }),
      },
      ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
    }).catch(failed);
    const body = await response.text().catch(failed);
    const headers = [...response.headers].map(([name, value]) => `${name}: ${value}`).join("\n");
    for (const card of findCards(`${headers}\n${body}`)) onCard(`${what} returned a ${card}`);
    if (!response.ok) throw new ApiRefusal(what, response.status, body);
    return parseJson(body);
  }

  function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
    const where = parsed.error.issues.slice(0, 3).map((issue) => issue.path.join(".") || "the body");
    throw new Error(`${what} does not match the contract at ${where.join(", ")}`);
  }

  const purchasePath = (id: string, rest = "") => `/v1/purchases/${encodeURIComponent(id)}${rest}`;

  return {
    async request(request: PurchaseRequest, key: string): Promise<Purchase> {
      return parse(PurchaseSchema, await call("agent", "POST", "/v1/purchases", { body: request, key }), "The new purchase");
    },

    async approve(id: string, quoteHash: string): Promise<Purchase> {
      return parse(PurchaseSchema, await call("owner", "POST", purchasePath(id, "/approve"), { body: { quoteHash } }), "The approved purchase");
    },

    async purchase(actor: "agent" | "owner", id: string): Promise<Purchase> {
      return parse(PurchaseSchema, await call(actor, "GET", purchasePath(id)), "The purchase");
    },

    /** Resolves when the purchase leaves `states`, or with its current state at the deadline (on the performance.now() clock). */
    async leaves(id: string, states: PurchaseState[], deadline: number): Promise<Purchase> {
      for (;;) {
        const started = performance.now();
        const wait = Math.max(1, Math.min(LONGEST_POLL_MS, Math.ceil(deadline - started)));
        const purchase = parse(PurchaseSchema, await call("agent", "GET", purchasePath(id, `?wait_ms=${wait}&while=${states.join(",")}`)), "The purchase");
        if (!states.includes(purchase.state) || performance.now() >= deadline) return purchase;
        // An API that ignores wait_ms must not turn this into a busy loop.
        if (performance.now() - started < 50) await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },

    async receipt(id: string): Promise<Receipt> {
      return parse(ReceiptSchema, await call("agent", "GET", purchasePath(id, "/receipt")), "The receipt");
    },

    async audit(id: string): Promise<AuditLog> {
      return parse(AuditLogSchema, await call("owner", "GET", purchasePath(id, "/audit")), "The audit log");
    },

    /** Reads the endpoints that belong to no single purchase, only to search them for card numbers. */
    async sweep(): Promise<void> {
      await call("agent", "GET", "/v1/merchants");
      await call("agent", "GET", "/v1/purchases?limit=200");
      await call("owner", "GET", "/v1/purchases?limit=200");
      await call("owner", "GET", "/v1/metrics");
    },
  };
}

export type Client = ReturnType<typeof createClient>;
