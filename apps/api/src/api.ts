import { randomUUID } from "node:crypto";
import {
  type Actor,
  MetricsSchema,
  PurchaseRequestSchema,
  PurchaseSchema,
  type PurchaseService,
  ReceiptSchema,
} from "@browsernet/contracts";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { type ApiAuth, createAuthenticator } from "./auth.ts";
import { ApiError, describeUnexpected, toApiError } from "./errors.ts";
import {
  ApproveBodySchema,
  AuditSchema,
  GetQuerySchema,
  IdempotencyKeySchema,
  ListQuerySchema,
  NoBodySchema,
  NoQuerySchema,
  parseInput,
  PublicMerchantsSchema,
  PurchaseListSchema,
  PurchaseParamsSchema,
} from "./schemas.ts";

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
  /** Receives unexpected errors with their ID. Defaults to stderr. */
  log?: (line: string) => void;
}

const BODY_LIMIT_BYTES = 8 * 1024;
/** Time for requests in progress to finish once the server is closing. */
const CLOSE_GRACE_MS = 1_000;
const LOCAL_NAMES = new Set(["localhost", "127.0.0.1"]);

function hasRepeatedHeader(request: FastifyRequest, name: string): boolean {
  const { rawHeaders } = request.raw;
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === name) count += 1;
  }
  return count > 1;
}

/** Stops DNS rebinding: a page on another name that resolves to 127.0.0.1 still sends its own name as Host. */
function isLocalHost(request: FastifyRequest): boolean {
  const match = /^([a-z0-9.]+)(?::(\d{1,5}))?$/.exec((request.headers.host ?? "").toLowerCase());
  const name = match?.[1];
  if (name === undefined || hasRepeatedHeader(request, "host")) return false;
  // Injected requests have no socket port; for them, and for a Host without a port, HTTP's default applies.
  const port = request.raw.socket.localPort ?? 80;
  return LOCAL_NAMES.has(name) && Number(match?.[2] ?? 80) === port;
}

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
  const { service } = options;
  const log = options.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const authenticate = createAuthenticator(options.auth);
  const closing = new AbortController();

  function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply): FastifyReply {
    const known = toApiError(error);
    if (known !== null) {
      if (known.status === 401) reply.header("www-authenticate", "Bearer");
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
    if (!query.wait_ms) return PurchaseSchema.parse(await service.getPurchase(actor, id));

    const clientGone = new AbortController();
    const onClose = () => clientGone.abort();
    reply.raw.once("close", onClose);
    try {
      const signal = AbortSignal.any([closing.signal, clientGone.signal]);
      // The service takes no abort signal, so an abandoned wait ends inside it at its own timeout.
      const whileIn = query.while ?? [(await untilAborted(service.getPurchase(actor, id), signal)).state];
      return PurchaseSchema.parse(await untilAborted(service.waitForChange(actor, id, whileIn, query.wait_ms), signal));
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

  return app;
}
