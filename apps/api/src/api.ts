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
  type PhoneConnector,
  PhoneSetupSchema,
  type ProductCatalog,
  ProductLookupSchema,
  ProductPageSchema,
  ProductSchema,
  ProductSearchSchema,
  PurchaseRequestSchema,
  PurchaseSchema,
  type PurchaseService,
  ReceiptSchema,
  SignInAnswerSchema,
  type StoreAccount,
  StoreAccountStatusSchema,
  TextConversationSchema,
  TextHelperChoiceSchema,
  type TextHelperChooser,
  TextHelpersSchema,
  type TextLine,
} from "@browsernet/contracts";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { agentRoutes, resourceMetadataUrl } from "./agent-routes.ts";
import type { AgentRegistry } from "./agents.ts";
import { type ApiAuth, createAuthenticator } from "./auth.ts";
import { ApiError, describeUnexpected, toApiError } from "./errors.ts";
import { hasRepeatedHeader, isLocalHost, originOf, portOf } from "./origin.ts";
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
} from "./schemas.ts";
import { SCOPE, type SignIn } from "./sign-in.ts";

type Access = "public" | "both" | Actor["kind"];

declare module "fastify" {
  interface FastifyContextConfig {
    access?: Access;
  }
  interface FastifyRequest {
    actor: Actor | null;
  }
}

export interface ApiOptions {
  service: PurchaseService;
  auth: ApiAuth;
  catalog: ProductCatalog;
  /** Null when the stores need no account of the owner's. */
  storeAccount: StoreAccount | null;
  texts: TextLine;
  helpers: TextHelperChooser;
  phone: PhoneConnector;
  agents: AgentRegistry;
  signIn: SignIn;
  info: Pick<AppInfo, "mode" | "limits" | "canTextPhones"> & { stdio: Omit<AppInfo["stdio"], "env"> };
  /** Receives unexpected errors with their ID. Defaults to stderr. */
  log?: (line: string) => void;
}

const BODY_LIMIT_BYTES = 8 * 1024;
/** Time for requests in progress to finish once the server is closing. */
const CLOSE_GRACE_MS = 1_000;

function actorOf(request: FastifyRequest): Actor {
  if (request.actor === null) throw new Error("A handler ran without an authenticated actor");
  return request.actor;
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
  const { service, catalog, storeAccount, texts, helpers, phone, agents, signIn, info } = options;
  const log = options.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const authenticate = createAuthenticator(options.auth);
  const closing = new AbortController();

  function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply): FastifyReply {
    const known = toApiError(error);
    if (known !== null) {
      if (known.status === 401) {
        // An agent app that finds this address starts the sign-in on its own.
        const forAgents = request.routeOptions.url === "/mcp";
        reply.header("www-authenticate", forAgents ? `Bearer resource_metadata="${resourceMetadataUrl(originOf(request))}", scope="${SCOPE}"` : "Bearer");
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

  app.decorateRequest("actor", null);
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
    if (!isLocalHost(request)) throw new ApiError(421, "MISDIRECTED_REQUEST", "The Host header does not name this server");
    if (closing.signal.aborted) throw new ApiError(503, "SHUTTING_DOWN", "BrowserNet is shutting down");

    // Unknown addresses have no access rule and need a credential too.
    const access = request.routeOptions.config.access ?? "both";
    if (access === "public") return;
    const actor = hasRepeatedHeader(request, "authorization") ? null : authenticate(request.headers.authorization);
    if (actor === null) throw new ApiError(401, "UNAUTHORIZED", "Send a valid credential as a bearer token");
    if (access !== "both" && access !== actor.kind) {
      throw new ApiError(403, "FORBIDDEN", access === "owner" ? "Only the owner can do this" : "Only an agent can do this");
    }
    request.actor = actor;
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
    const clientGone = new AbortController();
    const onClose = () => clientGone.abort();
    reply.raw.once("close", onClose);
    try {
      return await work(AbortSignal.any([closing.signal, clientGone.signal]));
    } catch (error) {
      if (clientGone.signal.aborted) {
        reply.hijack();
        return reply;
      }
      if (closing.signal.aborted) throw new ApiError(503, "SHUTTING_DOWN", "BrowserNet is shutting down");
      throw error;
    } finally {
      reply.raw.off("close", onClose);
    }
  }

  void app.register(agentRoutes, { signIn });

  app.get("/healthz", { config: { access: "public" } }, async () => ({ ok: true }));

  app.get("/v1/merchants", { config: { access: "both" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return PublicMerchantsSchema.parse(service.merchants());
  });

  app.post("/v1/purchases", { config: { access: "agent" } }, async (request, reply) => {
    parseInput(NoQuerySchema, request.query, "query");
    const key = parseInput(IdempotencyKeySchema, request.headers["idempotency-key"], "headers.idempotency-key");
    const body = parseInput(PurchaseRequestSchema, request.body, "body");
    const purchase = await service.requestPurchase(actorOf(request), body, key);
    return reply.code(202).send(PurchaseSchema.parse(purchase));
  });

  app.get("/v1/purchases", { config: { access: "both" } }, async (request) => {
    const { state, limit } = parseInput(ListQuerySchema, request.query, "query");
    const filter = { ...(state && { states: state }), ...(limit !== undefined && { limit }) };
    return PurchaseListSchema.parse(await service.listPurchases(actorOf(request), filter));
  });

  app.get("/v1/purchases/:id", { config: { access: "both" } }, async (request, reply) => {
    const id = purchaseId(request);
    const query = parseInput(GetQuerySchema, request.query, "query");
    const actor = actorOf(request);
    const { wait_ms: waitMs } = query;
    if (!waitMs) return PurchaseSchema.parse(await service.getPurchase(actor, id));

    return whileConnected(reply, async (signal) => {
      // The service takes no abort signal, so an abandoned wait ends inside it at its own timeout.
      const whileIn = query.while ?? [(await untilAborted(service.getPurchase(actor, id), signal)).state];
      return PurchaseSchema.parse(await untilAborted(service.waitForChange(actor, id, whileIn, waitMs), signal));
    });
  });

  app.post("/v1/purchases/:id/approve", { config: { access: "owner" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    const { quoteHash } = parseInput(ApproveBodySchema, request.body, "body");
    return PurchaseSchema.parse(await service.approve(actorOf(request), id, quoteHash));
  });

  app.post("/v1/purchases/:id/decline", { config: { access: "owner" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    return PurchaseSchema.parse(await service.decline(actorOf(request), id));
  });

  app.post("/v1/purchases/:id/cancel", { config: { access: "both" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    return PurchaseSchema.parse(await service.cancel(actorOf(request), id));
  });

  app.post("/v1/purchases/:id/check", { config: { access: "owner" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    return PurchaseSchema.parse(await service.checkNow(actorOf(request), id));
  });

  app.post("/v1/purchases/:id/retry", { config: { access: "owner" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    return PurchaseSchema.parse(await service.retry(actorOf(request), id));
  });

  app.post("/v1/purchases/:id/claim", { config: { access: "owner" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    const { orderId } = parseInput(ClaimBodySchema, request.body, "body");
    return PurchaseSchema.parse(await service.claimOrder(actorOf(request), id, orderId));
  });

  app.get("/v1/purchases/:id/receipt", { config: { access: "both" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    return ReceiptSchema.parse(await service.receipt(actorOf(request), id));
  });

  app.get("/v1/purchases/:id/audit", { config: { access: "owner" } }, async (request) => {
    const id = purchaseId(request);
    parseInput(NoQuerySchema, request.query, "query");
    return AuditSchema.parse(await service.audit(actorOf(request), id));
  });

  app.get("/v1/metrics", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return MetricsSchema.parse(await service.metrics(actorOf(request)));
  });

  app.post("/v1/products/search", { config: { access: "both" } }, async (request, reply) => {
    parseInput(NoQuerySchema, request.query, "query");
    const search = parseInput(ProductSearchSchema, request.body, "body");
    return whileConnected(reply, async (signal) => ProductPageSchema.parse(await untilAborted(catalog.search(search, signal), signal)));
  });

  app.post("/v1/products/lookup", { config: { access: "both" } }, async (request, reply) => {
    parseInput(NoQuerySchema, request.query, "query");
    const lookup = parseInput(ProductLookupSchema, request.body, "body");
    return whileConnected(reply, async (signal) => ProductSchema.parse(await untilAborted(catalog.lookup(lookup, signal), signal)));
  });

  app.get("/v1/app", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    const port = portOf(request);
    const { stdio, mode, limits, canTextPhones } = info;
    return AppInfoSchema.parse({
      mode,
      limits,
      mcpUrl: new URL("/mcp", `http://localhost:${port}`).href,
      stdio: { ...stdio, env: { BROWSERNET_API_URL: new URL(`http://127.0.0.1:${port}`).origin } },
      hasStoreAccount: storeAccount !== null,
      canTextPhones,
    });
  });

  function theStoreAccount(): StoreAccount {
    if (storeAccount === null) throw new ApiError(404, "NOT_FOUND", "The stores of this BrowserNet need no account");
    return storeAccount;
  }

  app.get("/v1/store-account", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return StoreAccountStatusSchema.parse(await theStoreAccount().status());
  });

  for (const action of ["connect", "disconnect"] as const) {
    app.post(`/v1/store-account/${action}`, { config: { access: "owner" } }, async (request) => {
      parseInput(NoQuerySchema, request.query, "query");
      parseInput(NoBodySchema, request.body, "body");
      return StoreAccountStatusSchema.parse(await theStoreAccount()[action]());
    });
  }

  /** What Shop's page sent back to the console through the owner's browser. */
  app.post("/v1/store-account/finish", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return StoreAccountStatusSchema.parse(await theStoreAccount().finish(parseInput(SignInAnswerSchema, request.body, "body")));
  });

  app.get("/v1/texts", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return TextConversationSchema.parse(texts.conversation());
  });

  /** As if the owner had sent it from their phone, so it can approve a purchase and is for the owner alone. */
  app.post("/v1/texts", { config: { access: "owner" } }, async (request, reply) => {
    parseInput(NoQuerySchema, request.query, "query");
    const { text } = parseInput(IncomingTextSchema, request.body, "body");
    return reply.code(202).send(TextConversationSchema.parse(await texts.receive(text)));
  });

  app.get("/v1/texts/helpers", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return TextHelpersSchema.parse(await helpers.list());
  });

  app.post("/v1/texts/helpers", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    const { id } = parseInput(TextHelperChoiceSchema, request.body, "body");
    return TextHelpersSchema.parse(await helpers.choose(id));
  });

  /** Whoever texts from the owner's number can approve purchases, so only the owner says which number that is. */
  app.post("/v1/texts/phone", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return PhoneAnswerSchema.parse(await phone.connect(parseInput(PhoneSetupSchema, request.body, "body")));
  });

  app.post("/v1/texts/phone/disconnect", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    return PhoneAnswerSchema.parse(await phone.disconnect());
  });

  app.get("/v1/agents", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return AgentListSchema.parse(agents.list());
  });

  app.post("/v1/agents", { config: { access: "owner" } }, async (request, reply) => {
    parseInput(NoQuerySchema, request.query, "query");
    const { name } = parseInput(NewAgentBodySchema, request.body, "body");
    return reply.code(201).send(NewAgentKeySchema.parse(await agents.createKey(name)));
  });

  app.post("/v1/agents/:id/disconnect", { config: { access: "owner" } }, async (request) => {
    const { id } = parseInput(AgentParamsSchema, request.params, "params");
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    const agent = await agents.disconnect(id);
    if (agent === null) throw new ApiError(404, "NOT_FOUND", "There is no such agent");
    return AgentConnectionSchema.parse(agent);
  });

  const requestGone = () => new ApiError(404, "NOT_FOUND", "This request has expired or was already decided");

  app.get("/v1/connect-requests/:id", { config: { access: "owner" } }, async (request) => {
    const { id } = parseInput(ConnectParamsSchema, request.params, "params");
    parseInput(NoQuerySchema, request.query, "query");
    const pending = signIn.pending(id);
    if (pending === null) throw requestGone();
    return ConnectRequestSchema.parse(pending);
  });

  app.post("/v1/connect-requests/:id/approve", { config: { access: "owner" } }, async (request) => {
    const { id } = parseInput(ConnectParamsSchema, request.params, "params");
    parseInput(NoQuerySchema, request.query, "query");
    const returnTo = signIn.approve(id, parseInput(ConnectApprovalSchema, request.body, "body"));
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
