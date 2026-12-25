import { randomUUID } from "node:crypto";
import {
  type Actor,
  AgentConnectionSchema,
  type AppInfo,
  AppInfoSchema,
  ConnectApprovalSchema,
  ConnectOutcomeSchema,
  ConnectRequestSchema,
  IncomingTextSchema,
  MetricsSchema,
  NewAgentKeySchema,
  PhoneAnswerSchema,
  PhoneSetupSchema,
  ProductLookupSchema,
  ProductPageSchema,
  ProductSchema,
  ProductSearchSchema,
  PurchaseRequestSchema,
  PurchaseSchema,
  ReceiptSchema,
  SignInAnswerSchema,
  type StoreAccount,
  StoreAccountStatusSchema,
  TextAnswerResultSchema,
  TextAnswerSchema,
  TextConversationSchema,
  TextHelperChoiceSchema,
  TextEventsAnswerSchema,
  TextEventsEndSchema,
  TextEventsSchema,
  ClaudeTaskAnswerSchema,
  ClaudeTaskSetupSchema,
  TextHelpersSchema,
  TextWaitResultSchema,
  TextWaitSchema,
} from "@browsernet/contracts";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { agentRoutes, resourceMetadataUrl } from "./agent-routes.ts";
import { accountRoutes, type Accounts } from "./account-routes.ts";
import { ApiError, describeUnexpected, toApiError } from "./errors.ts";
import { hasRepeatedHeader, originOf, portOf } from "./origin.ts";
import {
  AgentListSchema,
  AgentParamsSchema,
  ApproveBodySchema,
  AuditSchema,
  ClaimBodySchema,
  ConnectParamsSchema,
  GetQuerySchema,
  IdempotencyKeySchema,
  ListQuerySchema,
  NewAgentBodySchema,
  NoBodySchema,
  NoQuerySchema,
  parseInput,
  PublicMerchantsSchema,
  PurchaseListSchema,
  PurchaseParamsSchema,
  TextTurnParamsSchema,
} from "./schemas.ts";
import { SCOPE, type SignIn } from "./sign-in.ts";
import { type Caller, type Identify, type Space, spaceUnavailable } from "./space.ts";

/** "operator" is whoever runs a BrowserNet for many people. Being one gives no access to anybody's purchases. */
type Access = "public" | "both" | "operator" | Actor["kind"];

declare module "fastify" {
  interface FastifyContextConfig {
    access?: Access;
  }
  interface FastifyRequest {
    caller: Caller | null;
    /** This server's address as the client wrote it. Only for requests that name this server. */
    ownOrigin: string;
  }
}

export interface ApiOptions {
  /** The only way to anybody's space. */
  identify: Identify;
  signIn: SignIn;
  /** Null when there is one owner, who has a token instead of an account. */
  accounts: Accounts | null;
  info: Pick<AppInfo, "mode" | "limits" | "canTextPhones"> & { stdio: Omit<NonNullable<AppInfo["stdio"]>, "env"> | null };
  /** Where people and agents find it when it is on the internet. */
  publicUrl?: string | undefined;
  /** Receives unexpected errors with their ID. Defaults to stderr. */
  log?: (line: string) => void;
}

const BODY_LIMIT_BYTES = 8 * 1024;
/** The longest answer to a text, in a script that takes many bytes for each character. */
const ANSWER_LIMIT_BYTES = 32 * 1024;
/** Time for requests in progress to finish once the server is closing. */
const CLOSE_GRACE_MS = 1_000;
const WAIT_FOR_TEXT = "/v1/texts/turns/next";

export function callerOf(request: FastifyRequest): Caller {
  if (request.caller === null) throw new Error("A handler ran for nobody in particular");
  return request.caller;
}
const actorOf = (request: FastifyRequest): Actor => callerOf(request).actor;
function spaceOf(request: FastifyRequest): Space {
  const { space } = callerOf(request);
  if (space === null) throw spaceUnavailable();
  return space;
}

const noCredential = (): ApiError => new ApiError(401, "UNAUTHORIZED", "Send a valid credential as a bearer token");

/** Whether the owner has disconnected the agent while its request was being answered. */
function isDisconnected(request: FastifyRequest): boolean {
  const { actor } = callerOf(request);
  return actor.kind === "agent" && spaceOf(request).agents.isDisconnected(actor.id);
}

function purchaseId(request: FastifyRequest): string {
  return parseInput(PurchaseParamsSchema, request.params, "params").id;
}

/** Settles with `work`, or rejects as soon as `signal` aborts. A late result of `work` is dropped. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function createApi(options: ApiOptions): FastifyInstance {
  const { identify, signIn, accounts, info, publicUrl = null } = options;
  const log = options.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const closing = new AbortController();

  function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply): FastifyReply {
    const known = toApiError(error);
    if (known !== null) {
      if (known.status === 401) {
        // An agent app that finds this address starts the sign-in on its own.
        const forAgents = request.routeOptions.url === "/mcp";
        reply.header("www-authenticate", forAgents ? `Bearer resource_metadata="${resourceMetadataUrl(request.ownOrigin)}", scope="${SCOPE}"` : "Bearer");
      }
      return reply.code(known.status).send({ error: { code: known.code, message: known.message } });
    }
    const id = randomUUID();
    const route = request.routeOptions.url ?? "unmatched";
    log(`[browsernet-api] error ${id} in ${request.method} ${route}\n${describeUnexpected(error)}`);
    return reply.code(500).send({
      error: { code: "INTERNAL", message: `Something went wrong inside BrowserNet. Error ID: ${id}`, id },
    });
  }

  const app = Fastify({
    logger: false,
    bodyLimit: BODY_LIMIT_BYTES,
    requestTimeout: 15_000,
    // Requests that arrive while closing are answered by the onRequest hook, in the documented error shape.
    return503OnClosing: false,
    routerOptions: { maxParamLength: 100 },
    exposeHeadRoutes: false,
    frameworkErrors: (error, request, reply) => void sendError(error, request, reply),
  });

  const parseJson = app.getDefaultJsonParser("error", "error");
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    // Clients often send the JSON content type on a POST that has no body.
    if (body.length === 0) done(null, undefined);
    else parseJson(request, typeof body === "string" ? body : body.toString("utf8"), done);
  });

  app.decorateRequest("caller", null);
  app.decorateRequest("ownOrigin", "");
  app.setErrorHandler(sendError);
  app.setNotFoundHandler(() => {
    throw new ApiError(404, "NOT_FOUND", "There is nothing at this address");
  });

  app.addHook("onRoute", (route) => {
    if (route.config?.access === undefined) throw new Error(`Route ${String(route.method)} ${route.url} does not say who may call it`);
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    const origin = originOf(request, publicUrl);
    if (origin === null) throw new ApiError(421, "MISDIRECTED_REQUEST", "The Host header does not name this server");
    request.ownOrigin = origin;
    if (closing.signal.aborted) throw new ApiError(503, "SHUTTING_DOWN", "BrowserNet is shutting down");

    // Unknown addresses have no access rule and need a credential too.
    const access = request.routeOptions.config.access ?? "both";
    if (access === "public") return;
    const authorization = hasRepeatedHeader(request, "authorization") ? undefined : request.headers.authorization;
    if (access === "operator") {
      if (accounts?.isOperator(authorization) !== true) throw noCredential();
      return;
    }
    const caller = await identify(authorization);
    if (caller === null) throw noCredential();
    if (access !== "both" && access !== caller.actor.kind) {
      throw new ApiError(403, "FORBIDDEN", access === "owner" ? "Only the owner can do this" : "Only an agent can do this");
    }
    request.caller = caller;
    // Several windows of an agent can wait, and that says nothing about the one that works on a text.
    if (caller.actor.kind === "agent" && request.routeOptions.url !== WAIT_FOR_TEXT) caller.space?.turns.heard(caller.actor.id);
  });

  app.addHook("onSend", async (_request, reply) => {
    // A kept-alive connection would otherwise hold close() open until it idles out.
    if (closing.signal.aborted) reply.header("connection", "close");
  });

  app.addHook("preClose", async () => {
    closing.abort();
    // Node counts a client that connected and sent nothing as busy, and would wait up to a minute for it.
    setTimeout(() => app.server.closeAllConnections(), CLOSE_GRACE_MS).unref();
  });

  /** Aborts when the client hangs up or the server closes. */
  async function whileConnected<T>(reply: FastifyReply, work: (signal: AbortSignal) => Promise<T>): Promise<T | FastifyReply> {
    const stop = new AbortController();
    let isClientGone = false;
    const onClose = (): void => {
      isClientGone = true;
      stop.abort();
    };
    // AbortSignal.any would leave something behind at the signal that lives as long as the server, each time.
    const onClosing = (): void => stop.abort();
    if (closing.signal.aborted) stop.abort();
    closing.signal.addEventListener("abort", onClosing, { once: true });
    reply.raw.once("close", onClose);
    try {
      return await work(stop.signal);
    } catch (error) {
      if (isClientGone) {
        reply.hijack();
        return reply;
      }
      if (closing.signal.aborted) throw new ApiError(503, "SHUTTING_DOWN", "BrowserNet is shutting down");
      throw error;
    } finally {
      reply.raw.off("close", onClose);
      closing.signal.removeEventListener("abort", onClosing);
    }
  }

  void app.register(agentRoutes, { signIn, isOnInternet: publicUrl !== null });
  if (accounts !== null) void app.register(accountRoutes, { accounts });

  app.get("/healthz", { config: { access: "public" } }, async () => ({ ok: true }));

  app.get("/v1/merchants", { config: { access: "both" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return PublicMerchantsSchema.parse(spaceOf(request).service.merchants());
  });

  app.post("/v1/purchases", { config: { access: "agent" } }, async (request, reply) => {
    parseInput(NoQuerySchema, request.query, "query");
    const key = parseInput(IdempotencyKeySchema, request.headers["idempotency-key"], "headers.idempotency-key");
    const body = parseInput(PurchaseRequestSchema, request.body, "body");
    const purchase = await spaceOf(request).service.requestPurchase(actorOf(request), body, key);
    if (isDisconnected(request)) {
      await spaceOf(request).service.cancel(actorOf(request), purchase.id);
      throw noCredential();
    }
    return reply.code(202).send(PurchaseSchema.parse(purchase));
  });

  app.get("/v1/purchases", { config: { access: "both" } }, async (request) => {
    const { state, limit } = parseInput(ListQuerySchema, request.query, "query");
    const filter = { ...(state && { states: state }), ...(limit !== undefined && { limit }) };
    return PurchaseListSchema.parse(await spaceOf(request).service.listPurchases(actorOf(request), filter));
  });

  app.get("/v1/purchases/:id", { config: { access: "both" } }, async (request, reply) => {
    const id = purchaseId(request);
    const query = parseInput(GetQuerySchema, request.query, "query");
    const actor = actorOf(request);
    const { wait_ms: waitMs } = query;
    if (!waitMs) return PurchaseSchema.parse(await spaceOf(request).service.getPurchase(actor, id));

    return whileConnected(reply, async (signal) => {
      // The service takes no abort signal, so an abandoned wait ends inside it at its own timeout.
      const whileIn = query.while ?? [(await untilAborted(spaceOf(request).service.getPurchase(actor, id), signal)).state];
      const purchase = await untilAborted(spaceOf(request).service.waitForChange(actor, id, whileIn, waitMs), signal);
      if (isDisconnected(request)) throw noCredential();
      return PurchaseSchema.parse(purchase);
    });
  });

  app.post("/v1/purchases/:id/approve", { config: { access: "owner" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    const { quoteHash } = parseInput(ApproveBodySchema, request.body, "body");
    return PurchaseSchema.parse(await spaceOf(request).service.approve(actorOf(request), id, quoteHash));
  });

  app.post("/v1/purchases/:id/decline", { config: { access: "owner" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    return PurchaseSchema.parse(await spaceOf(request).service.decline(actorOf(request), id));
  });

  app.post("/v1/purchases/:id/cancel", { config: { access: "both" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    return PurchaseSchema.parse(await spaceOf(request).service.cancel(actorOf(request), id));
  });

  app.post("/v1/purchases/:id/check", { config: { access: "owner" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    return PurchaseSchema.parse(await spaceOf(request).service.checkNow(actorOf(request), id));
  });

  app.post("/v1/purchases/:id/retry", { config: { access: "owner" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    return PurchaseSchema.parse(await spaceOf(request).service.retry(actorOf(request), id));
  });

  app.post("/v1/purchases/:id/claim", { config: { access: "owner" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    const { orderId } = parseInput(ClaimBodySchema, request.body, "body");
    return PurchaseSchema.parse(await spaceOf(request).service.claimOrder(actorOf(request), id, orderId));
  });

  app.get("/v1/purchases/:id/receipt", { config: { access: "both" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    return ReceiptSchema.parse(await spaceOf(request).service.receipt(actorOf(request), id));
  });

  app.get("/v1/purchases/:id/audit", { config: { access: "owner" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    return AuditSchema.parse(await spaceOf(request).service.audit(actorOf(request), id));
  });

  app.get("/v1/metrics", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return MetricsSchema.parse(await spaceOf(request).service.metrics(actorOf(request)));
  });

  app.post("/v1/products/search", { config: { access: "both" } }, async (request, reply) => {
    parseInput(NoQuerySchema, request.query, "query");
    const search = parseInput(ProductSearchSchema, request.body, "body");
    return whileConnected(reply, async (signal) => ProductPageSchema.parse(await untilAborted(spaceOf(request).catalog.search(search, signal), signal)));
  });

  app.post("/v1/products/lookup", { config: { access: "both" } }, async (request, reply) => {
    parseInput(NoQuerySchema, request.query, "query");
    const lookup = parseInput(ProductLookupSchema, request.body, "body");
    return whileConnected(reply, async (signal) => ProductSchema.parse(await untilAborted(spaceOf(request).catalog.lookup(lookup, signal), signal)));
  });

  app.get("/v1/app", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    const port = portOf(request);
    const { stdio, mode, limits, canTextPhones } = info;
    const { space } = callerOf(request);
    return AppInfoSchema.parse({
      mode,
      limits,
      mcpUrl: new URL("/mcp", publicUrl ?? `http://localhost:${port}`).href,
      stdio: stdio && { ...stdio, env: { BROWSERNET_API_URL: new URL(`http://127.0.0.1:${port}`).origin } },
      // Only the practice shop does without one, and nobody has an account there.
      hasStoreAccount: space === null || space.storeAccount !== null,
      canTextPhones,
      hasAccounts: accounts !== null,
    });
  });

  function theStoreAccount(request: FastifyRequest): StoreAccount {
    const { storeAccount } = spaceOf(request);
    if (storeAccount === null) throw new ApiError(404, "NOT_FOUND", "The stores of this BrowserNet need no account");
    return storeAccount;
  }

  app.get("/v1/store-account", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return StoreAccountStatusSchema.parse(await theStoreAccount(request).status());
  });

  for (const action of ["connect", "disconnect"] as const) {
    app.post(`/v1/store-account/${action}`, { config: { access: "owner" } }, async (request) => {
      parseInput(NoQuerySchema, request.query, "query");
      parseInput(NoBodySchema, request.body, "body");
      return StoreAccountStatusSchema.parse(await theStoreAccount(request)[action]());
    });
  }

  /** What Shop's page sent back to the console through the owner's browser. */
  app.post("/v1/store-account/finish", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return StoreAccountStatusSchema.parse(await theStoreAccount(request).finish(parseInput(SignInAnswerSchema, request.body, "body")));
  });

  app.get("/v1/texts", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return TextConversationSchema.parse(spaceOf(request).texts.conversation());
  });

  /** As if the owner had sent it from their phone, so it can approve a purchase and is for the owner alone. */
  app.post("/v1/texts", { config: { access: "owner" } }, async (request, reply) => {
    parseInput(NoQuerySchema, request.query, "query");
    const text = parseInput(IncomingTextSchema, request.body, "body");
    return reply.code(202).send(TextConversationSchema.parse(await spaceOf(request).texts.receive(text)));
  });

  app.get("/v1/texts/helpers", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return TextHelpersSchema.parse(await spaceOf(request).helpers.list());
  });

  app.post("/v1/texts/helpers", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    const { id } = parseInput(TextHelperChoiceSchema, request.body, "body");
    return TextHelpersSchema.parse(await spaceOf(request).helpers.choose(id));
  });

  /** The task's token is a secret of the owner's. It goes in here and is never shown again. */
  app.post("/v1/texts/helpers/task", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    const { agentId, ...task } = parseInput(ClaudeTaskSetupSchema, request.body, "body");
    return ClaudeTaskAnswerSchema.parse(await spaceOf(request).helpers.wakeByTask(agentId, task));
  });

  app.post("/v1/texts/events", { config: { access: "agent" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return TextEventsAnswerSchema.parse(await spaceOf(request).events.subscribe(actorOf(request).id, parseInput(TextEventsSchema, request.body, "body")));
  });

  app.post("/v1/texts/events/end", { config: { access: "agent" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    await spaceOf(request).events.unsubscribe(actorOf(request).id, parseInput(TextEventsEndSchema, request.body, "body").url);
    return {};
  });

  /** For the one agent that the owner has chosen to answer. Any other learns that it is not the one, and nothing else. */
  app.post(WAIT_FOR_TEXT, { config: { access: "agent" } }, async (request, reply) => {
    parseInput(NoQuerySchema, request.query, "query");
    const wait = parseInput(TextWaitSchema, request.body, "body");
    return whileConnected(reply, async (signal) => TextWaitResultSchema.parse(await spaceOf(request).turns.next(actorOf(request).id, wait, signal)));
  });

  app.post("/v1/texts/turns/:id/answer", { config: { access: "agent" }, bodyLimit: ANSWER_LIMIT_BYTES }, async (request) => {
    const { id } = parseInput(TextTurnParamsSchema, request.params, "params");
    parseInput(NoQuerySchema, request.query, "query");
    const answer = parseInput(TextAnswerSchema, request.body, "body");
    return TextAnswerResultSchema.parse({ isDelivered: spaceOf(request).turns.answer(actorOf(request).id, id, answer) });
  });

  /** Whoever texts from the owner's number can approve purchases, so only the owner says which number that is. */
  app.post("/v1/texts/phone", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return PhoneAnswerSchema.parse(await spaceOf(request).phone.connect(parseInput(PhoneSetupSchema, request.body, "body")));
  });

  app.post("/v1/texts/phone/disconnect", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    return PhoneAnswerSchema.parse(await spaceOf(request).phone.disconnect());
  });

  app.get("/v1/agents", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return AgentListSchema.parse(spaceOf(request).agents.list());
  });

  app.post("/v1/agents", { config: { access: "owner" } }, async (request, reply) => {
    parseInput(NoQuerySchema, request.query, "query");
    const { name } = parseInput(NewAgentBodySchema, request.body, "body");
    return reply.code(201).send(NewAgentKeySchema.parse(await spaceOf(request).agents.createKey(name)));
  });

  app.post("/v1/agents/:id/disconnect", { config: { access: "owner" } }, async (request) => {
    const { id } = parseInput(AgentParamsSchema, request.params, "params");
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    const agent = await spaceOf(request).agents.disconnect(id);
    if (agent === null) throw new ApiError(404, "NOT_FOUND", "There is no such agent");
    return AgentConnectionSchema.parse(agent);
  });

  const requestGone = () => new ApiError(404, "NOT_FOUND", "This request has expired or was already decided");

  app.get("/v1/connect-requests/:id", { config: { access: "owner" } }, async (request) => {
    const { id } = parseInput(ConnectParamsSchema, request.params, "params");
    parseInput(NoQuerySchema, request.query, "query");
    const pending = signIn.pending(id, spaceOf(request).agents);
    if (pending === null) throw requestGone();
    return ConnectRequestSchema.parse(pending);
  });

  app.post("/v1/connect-requests/:id/approve", { config: { access: "owner" } }, async (request) => {
    const { id } = parseInput(ConnectParamsSchema, request.params, "params");
    parseInput(NoQuerySchema, request.query, "query");
    const returnTo = signIn.approve(id, parseInput(ConnectApprovalSchema, request.body, "body"), spaceOf(request).agents);
    if (returnTo === null) throw requestGone();
    return ConnectOutcomeSchema.parse({ returnTo });
  });

  app.post("/v1/connect-requests/:id/decline", { config: { access: "owner" } }, async (request) => {
    const { id } = parseInput(ConnectParamsSchema, request.params, "params");
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    const returnTo = signIn.decline(id);
    if (returnTo === null) throw requestGone();
    return ConnectOutcomeSchema.parse({ returnTo });
  });

  return app;
}
