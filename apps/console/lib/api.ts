import {
  type AccountInfo,
  AccountInfoSchema,
  type AgentConnection,
  AgentConnectionSchema,
  type AppInfo,
  AppInfoSchema,
  type AuditEvent,
  AuditEventSchema,
  ClaudeTaskAnswerSchema,
  type ClaudeTaskSetup,
  type ConnectApproval,
  ConnectOutcomeSchema,
  type ConnectRequest,
  ConnectRequestSchema,
  fetchWhole,
  type IncomingText,
  type Metrics,
  MetricsSchema,
  type NewAgentKey,
  NewAgentKeySchema,
  OrderSchema,
  type PhoneCode,
  type PhoneCodeAnswer,
  PhoneCodeAnswerSchema,
  type PhoneSignIn,
  type PhoneSignInAnswer,
  PhoneSignInAnswerSchema,
  PhoneSignInIdSchema,
  type PhoneSignInRequest,
  PhoneSignInSchema,
  type Purchase,
  PurchaseSchema,
  type PurchaseState,
  type Receipt,
  ReceiptSchema,
  type Secret,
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
  type WholeAnswer,
} from "@browsernet/contracts";
import { z } from "zod";

export type ApiProblem =
  /** No answer arrived. For an approval this does not say whether it was recorded. */
  | { kind: "unreachable" }
  | { kind: "unauthorized" }
  /** Whoever uses this browser has to sign in with their phone. */
  | { kind: "signed_out" }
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
  sendText(text: IncomingText): Promise<ApiResult<TextConversation>>;
  textHelpers(): Promise<ApiResult<TextHelpers>>;
  connectPhone(setup: PhoneSetup): Promise<ApiResult<PhoneAnswer>>;
  disconnectPhone(): Promise<ApiResult<PhoneAnswer>>;
  chooseTextHelper(id: TextHelperId | null): Promise<ApiResult<TextHelpers>>;
  /** Starts the task once, and keeps it when that worked. */
  wakeByTask(setup: ClaudeTaskSetup): Promise<ApiResult<{ problem: string | null }>>;
  agents(): Promise<ApiResult<AgentConnection[]>>;
  createAgentKey(name: string): Promise<ApiResult<NewAgentKey>>;
  disconnectAgent(id: string): Promise<ApiResult<AgentConnection>>;
  connectRequest(id: string): Promise<ApiResult<ConnectRequest>>;
  approveConnect(id: string, approval: ConnectApproval): Promise<ApiResult<{ returnTo: string }>>;
  declineConnect(id: string): Promise<ApiResult<{ returnTo: string }>>;

  /** The rest is only there where people sign in with their phones. */
  account(): Promise<ApiResult<AccountInfo>>;
  signOut(): Promise<ApiResult<unknown>>;
  signOutElsewhere(): Promise<ApiResult<unknown>>;
  deleteAccount(): Promise<ApiResult<unknown>>;
}

/** What a browser can do that is not signed in yet. */
export interface SignInApi {
  start(request: PhoneSignInRequest): Promise<ApiResult<PhoneSignInAnswer>>;
  get(id: string): Promise<ApiResult<PhoneSignIn>>;
  sendNewCode(id: string): Promise<ApiResult<PhoneSignInAnswer>>;
  enterCode(id: string, entry: PhoneCode): Promise<ApiResult<PhoneCodeAnswer>>;
}

/** The id goes into a URL path, so anything outside this alphabet never leaves the console. */
export const PurchaseIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const OrderIdSchema = OrderSchema.shape.id;
export const AgentIdSchema = PurchaseIdSchema;
export const ConnectIdSchema = PurchaseIdSchema;

const AuditSchema = z.object({ events: z.array(AuditEventSchema), intact: z.boolean() });
const ErrorBodySchema = z.object({ error: z.object({ code: z.enum(SERVICE_ERROR_CODES) }) });

interface CallOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** For a token that somebody got by signing in. When it is no longer good, they only have to do that again. */
  isSession?: boolean;
}
type Call = <T>(schema: z.ZodType<T>, path: string, post?: { body?: unknown; timeoutMs?: number }) => Promise<ApiResult<T>>;

function createCall(apiUrl: string, token: Secret | null, { fetch: send = fetch, timeoutMs = 10_000, isSession = false }: CallOptions): Call {
  return async (schema, path, post) => {
    let response: WholeAnswer;
    let body: unknown;
    try {
      const request = {
        method: post ? "POST" : "GET",
        headers: {
          ...(token !== null && { authorization: `Bearer ${token.reveal()}` }),
          ...(post?.body !== undefined && { "content-type": "application/json" }),
        },
        ...(post?.body !== undefined && { body: JSON.stringify(post.body) }),
        cache: "no-store",
        // A redirect could carry the token to another server.
        redirect: "error",
        timeoutMs: post?.timeoutMs ?? timeoutMs,
      } as const;
      response = await fetchWhole(`${apiUrl}${path}`, request, send);
      try {
        body = JSON.parse(response.body.toString("utf8"));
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
    if (response.status === 401) return { ok: false, problem: { kind: isSession ? "signed_out" : "unauthorized" } };
    const error = ErrorBodySchema.safeParse(body);
    if (error.success) return { ok: false, problem: { kind: "service", code: error.data.error.code } };
    return { ok: false, problem: { kind: "unexpected", status: response.status } };
  };
}

/** The service that carries the texts has to make room for a phone, or give its place back. */
const PHONE_TIMEOUT_MS = 20_000;

export function createSignInApi({ apiUrl }: { apiUrl: string }, options: CallOptions = {}): SignInApi {
  const call = createCall(apiUrl, null, options);
  const path = (id: string) => `/v1/phone-sign-ins/${PhoneSignInIdSchema.parse(id)}`;
  return {
    start: (request) => call(PhoneSignInAnswerSchema, "/v1/phone-sign-ins", { body: request, timeoutMs: PHONE_TIMEOUT_MS }),
    get: (id) => call(PhoneSignInSchema, path(id)),
    sendNewCode: (id) => call(PhoneSignInAnswerSchema, `${path(id)}/new-code`, {}),
    enterCode: (id, entry) => call(PhoneCodeAnswerSchema, `${path(id)}/code`, { body: entry, timeoutMs: PHONE_TIMEOUT_MS }),
  };
}

export function createOwnerApi({ apiUrl, ownerToken }: { apiUrl: string; ownerToken: Secret }, options: CallOptions & { cancelTimeoutMs?: number } = {}): OwnerApi {
  const call = createCall(apiUrl, ownerToken, options);
  /** Before a purchase is called off, the API asks the store once more, for up to 10 seconds. */
  const cancelTimeoutMs = options.cancelTimeoutMs ?? 20_000;
  /** The API asks the store for the sign-in and then for the account. */
  const finishTimeoutMs = 30_000;
  /** What is under way for the account ends first, and then its place at the phone service. */
  const deleteTimeoutMs = 40_000;
  const helperTimeoutMs = 20_000;
  /** Claude may have to be asked twice. */
  const taskTimeoutMs = 55_000;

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
    sendText: (text) => call(TextConversationSchema, "/v1/texts", { body: text }),
    connectPhone: (setup) => call(PhoneAnswerSchema, "/v1/texts/phone", { body: setup, timeoutMs: PHONE_TIMEOUT_MS }),
    disconnectPhone: () => call(PhoneAnswerSchema, "/v1/texts/phone/disconnect", { body: {}, timeoutMs: PHONE_TIMEOUT_MS }),
    // Both may first have to ask the agent's own program whether it is ready.
    textHelpers: () => call(TextHelpersSchema, "/v1/texts/helpers"),
    chooseTextHelper: (id) => call(TextHelpersSchema, "/v1/texts/helpers", { body: { id }, timeoutMs: helperTimeoutMs }),
    wakeByTask: (setup) => call(ClaudeTaskAnswerSchema, "/v1/texts/helpers/task", { body: setup, timeoutMs: taskTimeoutMs }),
    agents: () => call(z.array(AgentConnectionSchema), "/v1/agents"),
    createAgentKey: (name) => call(NewAgentKeySchema, "/v1/agents", { body: { name } }),
    disconnectAgent: (id) => call(AgentConnectionSchema, `${agentPath(id)}/disconnect`, {}),
    connectRequest: (id) => call(ConnectRequestSchema, connectPath(id)),
    approveConnect: (id, approval) => call(ConnectOutcomeSchema, `${connectPath(id)}/approve`, { body: approval }),
    declineConnect: (id) => call(ConnectOutcomeSchema, `${connectPath(id)}/decline`, {}),

    account: () => call(AccountInfoSchema, "/v1/account"),
    signOut: () => call(z.unknown(), "/v1/account/sign-out", {}),
    signOutElsewhere: () => call(z.unknown(), "/v1/account/sign-out-elsewhere", {}),
    deleteAccount: () => call(z.unknown(), "/v1/account/delete", { timeoutMs: deleteTimeoutMs }),
  };
}
