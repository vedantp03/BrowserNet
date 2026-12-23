import {
  type AgentConnection,
  AgentConnectionSchema,
  type AppInfo,
  AppInfoSchema,
  type AuditEvent,
  AuditEventSchema,
  type ConnectApproval,
  ConnectOutcomeSchema,
  type ConnectRequest,
  ConnectRequestSchema,
  type Metrics,
  MetricsSchema,
  type NewAgentKey,
  NewAgentKeySchema,
  OrderSchema,
  type Purchase,
  PurchaseSchema,
  type PurchaseState,
  type Receipt,
  ReceiptSchema,
  SERVICE_ERROR_CODES,
  type ServiceErrorCode,
  type SignInAnswer,
  type StoreAccountStatus,
  StoreAccountStatusSchema,
  type TextConversation,
  type PhoneAnswer,
  PhoneAnswerSchema,
  type PhoneSetup,
  TextConversationSchema,
  type TextHelperId,
  type TextHelpers,
  TextHelpersSchema,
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
  /** Calls off a purchase that the owner was going to pay. */
  cancel(id: string): Promise<ApiResult<Purchase>>;
  /** Says that one of the purchase's candidates is its order. */
  claim(id: string, orderId: string): Promise<ApiResult<Purchase>>;
  /** Looks at the store right away instead of at the next turn. */
  check(id: string): Promise<ApiResult<Purchase>>;
  retry(id: string): Promise<ApiResult<Purchase>>;

  info(): Promise<ApiResult<AppInfo>>;
  storeAccount(): Promise<ApiResult<StoreAccountStatus>>;
  connectStore(): Promise<ApiResult<StoreAccountStatus>>;
  disconnectStore(): Promise<ApiResult<StoreAccountStatus>>;
  /** Hands over what the store's page sent back through the owner's browser. */
  finishStore(answer: SignInAnswer): Promise<ApiResult<StoreAccountStatus>>;
  texts(): Promise<ApiResult<TextConversation>>;
  sendText(text: string): Promise<ApiResult<TextConversation>>;
  textHelpers(): Promise<ApiResult<TextHelpers>>;
  connectPhone(setup: PhoneSetup): Promise<ApiResult<PhoneAnswer>>;
  disconnectPhone(): Promise<ApiResult<PhoneAnswer>>;
  chooseTextHelper(id: TextHelperId | null): Promise<ApiResult<TextHelpers>>;
  agents(): Promise<ApiResult<AgentConnection[]>>;
  createAgentKey(name: string): Promise<ApiResult<NewAgentKey>>;
  disconnectAgent(id: string): Promise<ApiResult<AgentConnection>>;
  connectRequest(id: string): Promise<ApiResult<ConnectRequest>>;
  approveConnect(id: string, approval: ConnectApproval): Promise<ApiResult<{ returnTo: string }>>;
  declineConnect(id: string): Promise<ApiResult<{ returnTo: string }>>;
}

/** The id goes into a URL path, so anything outside this alphabet never leaves the console. */
export const PurchaseIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const OrderIdSchema = OrderSchema.shape.id;
export const AgentIdSchema = PurchaseIdSchema;
export const ConnectIdSchema = PurchaseIdSchema;

const AuditSchema = z.object({ events: z.array(AuditEventSchema), intact: z.boolean() });
const ErrorBodySchema = z.object({ error: z.object({ code: z.enum(SERVICE_ERROR_CODES) }) });

export function createOwnerApi(config: ConsoleConfig, options: { fetch?: typeof fetch; timeoutMs?: number; cancelTimeoutMs?: number } = {}): OwnerApi {
  const send = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  /** Before a purchase is called off, the API asks the store once more, for up to 10 seconds. */
  const cancelTimeoutMs = options.cancelTimeoutMs ?? 20_000;
  /** The API asks the store for the sign-in and then for the account. */
  const finishTimeoutMs = 30_000;
  const helperTimeoutMs = 20_000;

  async function call<T>(schema: z.ZodType<T>, path: string, post?: { body?: unknown; timeoutMs?: number }): Promise<ApiResult<T>> {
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
        signal: AbortSignal.timeout(post?.timeoutMs ?? timeoutMs),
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

  const agentPath = (id: string) => `/v1/agents/${AgentIdSchema.parse(id)}`;
  const connectPath = (id: string) => `/v1/connect-requests/${ConnectIdSchema.parse(id)}`;
  const purchasePath = (id: string) => `/v1/purchases/${PurchaseIdSchema.parse(id)}`;

  return {
    list: (states, limit) => call(z.array(PurchaseSchema), `/v1/purchases?state=${states.join(",")}&limit=${limit}`),
    get: (id) => call(PurchaseSchema, purchasePath(id)),
    audit: (id) => call(AuditSchema, `${purchasePath(id)}/audit`),
    receipt: (id) => call(ReceiptSchema, `${purchasePath(id)}/receipt`),
    metrics: () => call(MetricsSchema, "/v1/metrics"),
    approve: (id, quoteHash) => call(PurchaseSchema, `${purchasePath(id)}/approve`, { body: { quoteHash } }),
    decline: (id) => call(PurchaseSchema, `${purchasePath(id)}/decline`, {}),
    cancel: (id) => call(PurchaseSchema, `${purchasePath(id)}/cancel`, { timeoutMs: cancelTimeoutMs }),
    claim: (id, orderId) => call(PurchaseSchema, `${purchasePath(id)}/claim`, { body: { orderId } }),
    check: (id) => call(PurchaseSchema, `${purchasePath(id)}/check`, {}),
    retry: (id) => call(PurchaseSchema, `${purchasePath(id)}/retry`, {}),

    info: () => call(AppInfoSchema, "/v1/app"),
    storeAccount: () => call(StoreAccountStatusSchema, "/v1/store-account"),
    connectStore: () => call(StoreAccountStatusSchema, "/v1/store-account/connect", {}),
    disconnectStore: () => call(StoreAccountStatusSchema, "/v1/store-account/disconnect", {}),
    finishStore: (answer) => call(StoreAccountStatusSchema, "/v1/store-account/finish", { body: answer, timeoutMs: finishTimeoutMs }),
    texts: () => call(TextConversationSchema, "/v1/texts"),
    sendText: (text) => call(TextConversationSchema, "/v1/texts", { body: { text } }),
    // Photon has to make room for the number, or give it back.
    connectPhone: (setup) => call(PhoneAnswerSchema, "/v1/texts/phone", { body: setup, timeoutMs: helperTimeoutMs }),
    disconnectPhone: () => call(PhoneAnswerSchema, "/v1/texts/phone/disconnect", { body: {}, timeoutMs: helperTimeoutMs }),
    // Both may first have to ask the agent's own program whether it is ready.
    textHelpers: () => call(TextHelpersSchema, "/v1/texts/helpers"),
    chooseTextHelper: (id) => call(TextHelpersSchema, "/v1/texts/helpers", { body: { id }, timeoutMs: helperTimeoutMs }),
    agents: () => call(z.array(AgentConnectionSchema), "/v1/agents"),
    createAgentKey: (name) => call(NewAgentKeySchema, "/v1/agents", { body: { name } }),
    disconnectAgent: (id) => call(AgentConnectionSchema, `${agentPath(id)}/disconnect`, {}),
    connectRequest: (id) => call(ConnectRequestSchema, connectPath(id)),
    approveConnect: (id, approval) => call(ConnectOutcomeSchema, `${connectPath(id)}/approve`, { body: approval }),
    declineConnect: (id) => call(ConnectOutcomeSchema, `${connectPath(id)}/decline`, {}),
  };
}
