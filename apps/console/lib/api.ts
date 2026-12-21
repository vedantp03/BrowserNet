import {
  type AuditEvent,
  AuditEventSchema,
  type Metrics,
  MetricsSchema,
  type Purchase,
  PurchaseSchema,
  type PurchaseState,
  type Receipt,
  ReceiptSchema,
  SERVICE_ERROR_CODES,
  type ServiceErrorCode,
} from "@browsernet/contracts";
import { z } from "zod";
import type { ConsoleConfig } from "./config.ts";

export type ApiProblem =
  /** No answer arrived. For an approval this does not say whether it was recorded. */
  | { kind: "unreachable" }
  | { kind: "unauthorized" }
  | { kind: "service"; code: ServiceErrorCode }
  /** An answer arrived that the contracts do not describe. */
  | { kind: "unexpected"; status: number };

export type ApiResult<T> = { ok: true; data: T } | { ok: false; problem: ApiProblem };

export interface Audit {
  events: AuditEvent[];
  intact: boolean;
}

export interface OwnerApi {
  list(states: readonly PurchaseState[], limit: number): Promise<ApiResult<Purchase[]>>;
  get(id: string): Promise<ApiResult<Purchase>>;
  audit(id: string): Promise<ApiResult<Audit>>;
  receipt(id: string): Promise<ApiResult<Receipt>>;
  metrics(): Promise<ApiResult<Metrics>>;
  approve(id: string, quoteHash: string): Promise<ApiResult<Purchase>>;
  decline(id: string): Promise<ApiResult<Purchase>>;
}

/** The id goes into a URL path, so anything outside this alphabet never leaves the console. */
export const PurchaseIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

const AuditSchema = z.object({ events: z.array(AuditEventSchema), intact: z.boolean() });
const ErrorBodySchema = z.object({ error: z.object({ code: z.enum(SERVICE_ERROR_CODES) }) });

export function createOwnerApi(config: ConsoleConfig, options: { fetch?: typeof fetch; timeoutMs?: number } = {}): OwnerApi {
  const send = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function call<T>(schema: z.ZodType<T>, path: string, post?: { body?: unknown }): Promise<ApiResult<T>> {
    let response: Response;
    let body: unknown;
    try {
      response = await send(`${config.apiUrl}${path}`, {
        method: post ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${config.ownerToken.reveal()}`,
          ...(post?.body !== undefined && { "content-type": "application/json" }),
        },
        ...(post?.body !== undefined && { body: JSON.stringify(post.body) }),
        cache: "no-store",
        // A redirect could carry the token to another server.
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
    } catch {
      return { ok: false, problem: { kind: "unreachable" } };
    }

    if (response.ok) {
      const parsed = schema.safeParse(body);
      return parsed.success ? { ok: true, data: parsed.data } : { ok: false, problem: { kind: "unexpected", status: response.status } };
    }
    if (response.status === 401) return { ok: false, problem: { kind: "unauthorized" } };
    const error = ErrorBodySchema.safeParse(body);
    if (error.success) return { ok: false, problem: { kind: "service", code: error.data.error.code } };
    return { ok: false, problem: { kind: "unexpected", status: response.status } };
  }

  const purchasePath = (id: string) => `/v1/purchases/${PurchaseIdSchema.parse(id)}`;

  return {
    list: (states, limit) => call(z.array(PurchaseSchema), `/v1/purchases?state=${states.join(",")}&limit=${limit}`),
    get: (id) => call(PurchaseSchema, purchasePath(id)),
    audit: (id) => call(AuditSchema, `${purchasePath(id)}/audit`),
    receipt: (id) => call(ReceiptSchema, `${purchasePath(id)}/receipt`),
    metrics: () => call(MetricsSchema, "/v1/metrics"),
    approve: (id, quoteHash) => call(PurchaseSchema, `${purchasePath(id)}/approve`, { body: { quoteHash } }),
    decline: (id) => call(PurchaseSchema, `${purchasePath(id)}/decline`, {}),
  };
}
