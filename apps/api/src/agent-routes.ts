import { createMcpServer } from "@browsernet/mcp";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createAgentProgram } from "./agent-program.ts";
import { bearerOf } from "./auth.ts";
import { ApiError, toApiError } from "./errors.ts";
import { portOf } from "./origin.ts";
import { type SignIn, SignInError } from "./sign-in.ts";

/** An MCP client describes itself and its tools in some of its messages. */
const MCP_BODY_LIMIT_BYTES = 128 * 1024;

export const resourceMetadataUrl = (origin: string): string => `${origin}/.well-known/oauth-protected-resource/mcp`;

/** Apps that run on servers of their own, and may name their website when they connect. */
const HOSTED_APPS = new Set(["https://claude.ai", "https://claude.com", "https://chatgpt.com"]);

/** A web page elsewhere has no business here, even though it could not know a token. */
function isForeignPage(origin: string | undefined, isOnInternet: boolean): boolean {
  // "null" is what a sandboxed or local page sends. An app with a scheme of its own is no web page.
  if (origin === undefined || !/^(?:https?:|null$)/i.test(origin)) return false;
  if (isOnInternet && HOSTED_APPS.has(origin)) return false;
  return !URL.canParse(origin) || !["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname);
}

/**
 * Where agent apps connect: the Model Context Protocol over HTTP, and the sign-in in front of it. The MCP
 * server calls this same API with the agent's own token, so it can do exactly what that agent may do.
 */
export async function agentRoutes(app: FastifyInstance, { signIn, isOnInternet }: { signIn: SignIn; isOnInternet: boolean }): Promise<void> {
  async function handleMessage(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    if (isForeignPage(request.headers.origin, isOnInternet)) throw new ApiError(403, "FORBIDDEN", "Web pages cannot connect here");
    if (request.body === undefined || request.body === null) throw new ApiError(400, "INVALID_REQUEST", "The message is missing");
    // The limits count requests, and a list could carry a hundred calls. The protocol has no lists any more.
    if (Array.isArray(request.body)) throw new ApiError(400, "INVALID_REQUEST", "Send one message at a time");
    const agentKey = bearerOf(request.headers.authorization);
    if (agentKey === null) throw new ApiError(401, "UNAUTHORIZED", "Send a valid credential as a bearer token");

    const server = createMcpServer({ apiUrl: `http://127.0.0.1:${portOf(request)}`, agentKey });
    // Without sessions, a restart of BrowserNet goes unnoticed by the agent.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.setHeader("cache-control", "no-store");
    reply.raw.once("close", () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(request.raw, reply.raw, request.body);
    return reply;
  }

  app.post("/mcp", { config: { access: "agent" }, bodyLimit: MCP_BODY_LIMIT_BYTES }, handleMessage);
  app.route({
    method: ["GET", "DELETE"],
    url: "/mcp",
    config: { access: "agent" },
    handler: async (_request, reply) => {
      reply.header("allow", "POST");
      throw new ApiError(405, "METHOD_NOT_ALLOWED", "Send MCP messages with POST. There are no sessions or streams to open or close");
    },
  });

  const open = { config: { access: "public" } } as const;
  const agentProgram = createAgentProgram();
  app.get("/agent.mjs", open, async (request, reply) => reply.type("text/javascript; charset=utf-8").send(await agentProgram(request.ownOrigin)));

  const resourceMetadata = async (request: FastifyRequest) => signIn.resourceMetadata(request.ownOrigin);
  app.get("/.well-known/oauth-protected-resource", open, resourceMetadata);
  app.get("/.well-known/oauth-protected-resource/mcp", open, resourceMetadata);
  app.get("/.well-known/oauth-authorization-server", open, async (request) => signIn.metadata(request.ownOrigin));

  // Apps try several of these. "Not here" is an answer, and "sign in first" is not.
  app.get("/.well-known/*", open, async () => {
    throw new ApiError(404, "NOT_FOUND", "There is nothing at this address");
  });

  /** OAuth has its own form for errors, and its token requests are web forms. */
  await app.register(async (oauth) => {
    oauth.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
      const fields = [...new URLSearchParams(typeof body === "string" ? body : body.toString("utf8"))];
      const names = new Set(fields.map(([name]) => name));
      if (names.size === fields.length) done(null, Object.fromEntries(fields));
      else done(new SignInError("invalid_request", "A field was sent more than once"), undefined);
    });
    const inherited = oauth.errorHandler;
    oauth.setErrorHandler((error, request, reply) => {
      if (error instanceof SignInError) return reply.code(400).send({ error: error.code, error_description: error.message });
      const known = toApiError(error);
      if (known === null) return inherited(error, request, reply);
      return reply.code(known.status).send({ error: known.status === 429 || known.status >= 500 ? "temporarily_unavailable" : "invalid_request", error_description: known.message });
    });

    oauth.post("/oauth/register", open, async (request, reply) => reply.code(201).send(signIn.register(request.body)));
    oauth.post("/oauth/token", open, async (request) => signIn.exchange(request.body, request.ownOrigin));
    oauth.post("/oauth/revoke", open, async (request) => {
      await signIn.revoke(request.body);
      return {};
    });
    oauth.get("/oauth/authorize", open, async (request, reply) => {
      try {
        return reply.redirect(signIn.authorize(request.query, request.ownOrigin), 302);
      } catch (error) {
        if (!(error instanceof SignInError)) throw error;
        // A person reads this one, in a browser.
        return reply.code(400).type("text/plain; charset=utf-8").send(error.message);
      }
    });
  });
}
