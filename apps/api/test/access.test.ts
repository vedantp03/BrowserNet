import { describe, expect, it } from "vitest";
import { createApi } from "../src/api.ts";
import type { ApiAuth } from "../src/auth.ts";
import { onlyOwner } from "../src/space.ts";
import { createFakeService, QUOTE_HASH, REQUEST } from "./fake-service.ts";
import { AGENT_KEY, AUTH, bearer, fakeParts, openApi, OWNER_TOKEN, type TestApi } from "./helpers.ts";

type Method = "GET" | "POST";
interface Route {
  method: Method;
  path: string;
  pattern: string;
  agent: number;
  owner: number;
  body?: Record<string, unknown>;
  /** Answered by the API itself, without the service, the catalog or the store account. */
  ownWork?: true;
}

const ROUTES: Route[] = [
  { method: "GET", pattern: "/v1/merchants", path: "/v1/merchants", agent: 200, owner: 200 },
  { method: "POST", pattern: "/v1/purchases", path: "/v1/purchases", agent: 202, owner: 403, body: { ...REQUEST } },
  { method: "GET", pattern: "/v1/purchases", path: "/v1/purchases", agent: 200, owner: 200 },
  { method: "GET", pattern: "/v1/purchases/:id", path: "/v1/purchases/pur_1", agent: 200, owner: 200 },
  { method: "POST", pattern: "/v1/purchases/:id/approve", path: "/v1/purchases/pur_1/approve", agent: 403, owner: 200, body: { quoteHash: QUOTE_HASH } },
  { method: "POST", pattern: "/v1/purchases/:id/decline", path: "/v1/purchases/pur_1/decline", agent: 403, owner: 200 },
  { method: "POST", pattern: "/v1/purchases/:id/cancel", path: "/v1/purchases/pur_1/cancel", agent: 200, owner: 200 },
  { method: "GET", pattern: "/v1/purchases/:id/receipt", path: "/v1/purchases/pur_1/receipt", agent: 200, owner: 200 },
  { method: "GET", pattern: "/v1/purchases/:id/audit", path: "/v1/purchases/pur_1/audit", agent: 403, owner: 200 },
  { method: "GET", pattern: "/v1/metrics", path: "/v1/metrics", agent: 403, owner: 200 },
  { method: "POST", pattern: "/v1/purchases/:id/retry", path: "/v1/purchases/pur_1/retry", agent: 403, owner: 200 },
  { method: "POST", pattern: "/v1/purchases/:id/check", path: "/v1/purchases/pur_1/check", agent: 403, owner: 200 },
  { method: "POST", pattern: "/v1/purchases/:id/claim", path: "/v1/purchases/pur_1/claim", agent: 403, owner: 200, body: { orderId: "1" } },
  { method: "POST", pattern: "/v1/products/search", path: "/v1/products/search", agent: 200, owner: 200, body: { query: "socks" } },
  { method: "POST", pattern: "/v1/products/lookup", path: "/v1/products/lookup", agent: 200, owner: 200, body: { productId: "p1" } },
  { method: "GET", pattern: "/v1/store-account", path: "/v1/store-account", agent: 403, owner: 200 },
  { method: "POST", pattern: "/v1/store-account/connect", path: "/v1/store-account/connect", agent: 403, owner: 200 },
  { method: "POST", pattern: "/v1/store-account/disconnect", path: "/v1/store-account/disconnect", agent: 403, owner: 200 },
  { method: "POST", pattern: "/v1/store-account/finish", path: "/v1/store-account/finish", agent: 403, owner: 200, body: { state: "s", code: "c" } },
  { method: "GET", pattern: "/v1/texts", path: "/v1/texts", agent: 403, owner: 200 },
  { method: "POST", pattern: "/v1/texts", path: "/v1/texts", agent: 403, owner: 202, body: { text: "YES", seen: null } },
  { method: "GET", pattern: "/v1/texts/helpers", path: "/v1/texts/helpers", agent: 403, owner: 200 },
  { method: "POST", pattern: "/v1/texts/helpers", path: "/v1/texts/helpers", agent: 403, owner: 200, body: { id: "claude-code" } },
  { method: "POST", pattern: "/v1/texts/helpers/task", path: "/v1/texts/helpers/task", agent: 403, owner: 200, body: { agentId: "agent_1", address: "https://api.anthropic.com/v1/claude_code/routines/trig_1/fire", token: `sk-ant-${"x".repeat(20)}` } },
  { method: "POST", pattern: "/v1/texts/events", path: "/v1/texts/events", agent: 200, owner: 403, body: { url: "https://app.example/hook", secret: `whsec_${"A".repeat(32)}` } },
  { method: "POST", pattern: "/v1/texts/events/end", path: "/v1/texts/events/end", agent: 200, owner: 403, body: { url: "https://app.example/hook" } },
  { method: "POST", pattern: "/v1/texts/turns/next", path: "/v1/texts/turns/next", agent: 200, owner: 403, body: { waitMs: 0 } },
  { method: "POST", pattern: "/v1/texts/turns/:id/answer", path: "/v1/texts/turns/text_1/answer", agent: 200, owner: 403, body: { text: "Here.", isProblem: false } },
  { method: "POST", pattern: "/v1/texts/phone", path: "/v1/texts/phone", agent: 403, owner: 200, body: { owner: "+14155550100" } },
  { method: "POST", pattern: "/v1/texts/phone/disconnect", path: "/v1/texts/phone/disconnect", agent: 403, owner: 200 },
  { method: "GET", pattern: "/v1/app", path: "/v1/app", agent: 403, owner: 200, ownWork: true },
  { method: "GET", pattern: "/v1/agents", path: "/v1/agents", agent: 403, owner: 200, ownWork: true },
  { method: "POST", pattern: "/v1/agents", path: "/v1/agents", agent: 403, owner: 201, body: { name: "New" }, ownWork: true },
  { method: "POST", pattern: "/v1/agents/:id/disconnect", path: "/v1/agents/agent_x/disconnect", agent: 403, owner: 404, ownWork: true },
  { method: "GET", pattern: "/v1/connect-requests/:id", path: "/v1/connect-requests/x", agent: 403, owner: 404, ownWork: true },
  { method: "POST", pattern: "/v1/connect-requests/:id/approve", path: "/v1/connect-requests/x/approve", agent: 403, owner: 404, body: { name: "New" }, ownWork: true },
  { method: "POST", pattern: "/v1/connect-requests/:id/decline", path: "/v1/connect-requests/x/decline", agent: 403, owner: 404, ownWork: true },
];

/** The sign-in for agent apps has no credential yet. connect.test.ts covers what it lets through, and /mcp. */
const OPEN_ROUTES = [
  "GET /healthz",
  "GET /agent.mjs",
  "GET /.well-known/oauth-protected-resource",
  "GET /.well-known/oauth-protected-resource/mcp",
  "GET /.well-known/oauth-authorization-server",
  "GET /oauth/authorize",
  "POST /oauth/register",
  "POST /oauth/token",
  "POST /oauth/revoke",
];
const MCP_ROUTES = ["POST /mcp", "GET /mcp", "DELETE /mcp"];

const NOT_CREDENTIALS: [string, Record<string, string>][] = [
  ["nothing", {}],
  ["an unknown token", bearer("not-a-real-token")],
  ["an empty bearer", { authorization: "Bearer " }],
  ["the owner token as basic auth", { authorization: `Basic ${Buffer.from(`owner:${OWNER_TOKEN}`).toString("base64")}` }],
  ["the owner token without a scheme", { authorization: OWNER_TOKEN }],
  ["a prefix of the owner token", bearer(OWNER_TOKEN.slice(0, -1))],
  ["the owner token with more after it", bearer(`${OWNER_TOKEN}x`)],
  ["two tokens in one header", { authorization: `Bearer ${AGENT_KEY}, Bearer ${OWNER_TOKEN}` }],
  ["the owner token in other headers", { "x-api-key": OWNER_TOKEN, cookie: `token=${OWNER_TOKEN}`, "proxy-authorization": `Bearer ${OWNER_TOKEN}` }],
  ["an agent id instead of its key", bearer("agent-a")],
];

function send({ app }: TestApi, route: Route, headers: Record<string, string>) {
  return app.inject({
    method: route.method,
    url: route.path,
    headers: { "idempotency-key": "key-1", ...headers },
    ...(route.body && { payload: route.body }),
  });
}

/** Reads the methods and full paths out of Fastify's own route tree. */
function registeredRoutes(tree: string): string[] {
  const parents: string[] = [];
  return tree.split("\n").flatMap((line) => {
    const match = /^([│ ]*)[├└]── (\S+) \(([A-Z, ]+)\)/.exec(line);
    if (!match) return [];
    const [, indent = "", segment = "", methods = ""] = match;
    const depth = indent.length / 4;
    const path = `${parents[depth - 1] ?? ""}${segment}`;
    parents[depth] = path;
    return methods.split(", ").map((method) => `${method} ${path}`);
  });
}

describe("who may call what", () => {
  it("covers every registered route in this table", async () => {
    const { app } = await openApi();
    await app.ready();
    // Fastify's tree leaves out what comes before the star.
    expect([app.hasRoute({ method: "GET", url: "/.well-known/*" }), app.hasRoute({ method: "GET", url: "*" }), app.hasRoute({ method: "GET", url: "/*" })]).toEqual([true, false, false]);
    const expected = [...ROUTES.map((route) => `${route.method} ${route.pattern}`), ...OPEN_ROUTES, "GET *", ...MCP_ROUTES];
    expect(registeredRoutes(app.printRoutes({ commonPrefix: false })).toSorted()).toEqual(expected.toSorted());
  });

  for (const route of ROUTES) {
    const name = `${route.method} ${route.pattern}`;

    it.each(NOT_CREDENTIALS)(`${name} is 401 with %s, and the service is not called`, async (_label, headers) => {
      const api = await openApi();
      const response = await send(api, route, headers);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: { code: "UNAUTHORIZED", message: expect.any(String) } });
      expect(response.headers["www-authenticate"]).toBe("Bearer");
      expect(api.service.calls).toEqual([]);
    });

    it(`${name} is ${route.agent} for an agent and ${route.owner} for the owner`, async () => {
      for (const [token, status] of [[AGENT_KEY, route.agent], [OWNER_TOKEN, route.owner]] as const) {
        const api = await openApi();
        const response = await send(api, route, bearer(token));
        expect(response.statusCode).toBe(status);
        if (status === 403) {
          expect(response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
          expect(api.service.calls).toEqual([]);
          expect(api.parts.calls).toEqual([]);
          expect(api.parts.agents.list()).toEqual([]);
        } else {
          expect([...api.service.calls, ...api.parts.calls]).toHaveLength(route.ownWork ? 0 : 1);
          // Whatever the parts attach to their answers stays inside.
          expect(response.body).not.toContain("internal-");
        }
      }
    });
  }

  it("serves /healthz to anyone", async () => {
    const { app } = await openApi();
    const response = await app.inject("/healthz");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
  });

  it("needs a credential even to learn that an address does not exist", async () => {
    const { app } = await openApi();
    for (const url of ["/", "/v1", "/v1/purchases/pur_1/approve/", "//v1/metrics", "/V1/metrics", "/healthz/x"]) {
      expect((await app.inject(url)).statusCode, url).toBe(401);
      const known = await app.inject({ url, headers: bearer(OWNER_TOKEN) });
      expect(known.statusCode, url).toBe(404);
      expect(known.json()).toEqual({ error: { code: "NOT_FOUND", message: expect.any(String) } });
    }
  });

  it("does not answer other methods on known addresses", async () => {
    const { app, service } = await openApi();
    for (const method of ["PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const) {
      expect((await app.inject({ method, url: "/v1/purchases/pur_1" })).statusCode, method).toBe(401);
      expect((await app.inject({ method, url: "/v1/purchases/pur_1", headers: bearer(OWNER_TOKEN) })).statusCode, method).toBe(404);
    }
    expect(service.calls).toEqual([]);
  });

  it("passes on the identity that belongs to the key and ignores identities in the request", async () => {
    const api = await openApi();
    const spoof = { "x-agent-id": "agent-b", "x-forwarded-user": "owner", "x-actor-kind": "owner" };
    await api.app.inject({ url: "/v1/purchases", headers: { ...bearer(AGENT_KEY), ...spoof } });
    await api.app.inject({ url: "/v1/purchases", headers: { authorization: `bearer ${OWNER_TOKEN}` } });
    expect(api.service.calls.map((call) => call.args[0])).toEqual([
      { kind: "agent", id: "agent-a" },
      { kind: "owner", id: "owner" },
    ]);
  });

  it("answers a malformed address without calling the service", async () => {
    const { app, service } = await openApi();
    for (const [url, status] of [["/v1/purchases/%zz", 400], [`/v1/purchases/${"a".repeat(101)}`, 414]] as const) {
      const response = await app.inject(url);
      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual({ error: { code: "INVALID_REQUEST", message: "The request is not valid" } });
    }
    expect(service.calls).toEqual([]);
  });

  it("checks the credential before it reads the body", async () => {
    const { app } = await openApi();
    const response = await app.inject({
      method: "POST",
      url: "/v1/purchases",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ reason: "x".repeat(100_000) }),
    });
    expect(response.statusCode).toBe(401);
  });
});

describe("startup checks", async () => {
  const service = createFakeService();
  const parts = await fakeParts();
  const start = (auth: ApiAuth) => () => createApi({ ...parts, identify: onlyOwner(auth, { ...parts.space, service }) });

  it("refuses an agent key that equals the owner token", () => {
    expect(start({ ownerToken: "same", agentKeys: { other: "agent-a", same: "agent-b" } })).toThrow(/equals the owner token/);
  });

  it("refuses credentials that are empty or cannot be sent in a header", () => {
    for (const ownerToken of ["", "has space", "line\nbreak", "caf\u00e9"]) {
      expect(start({ ownerToken, agentKeys: {} })).toThrow(/owner token/);
      expect(start({ ownerToken: "owner", agentKeys: { [ownerToken]: "agent-a" } })).toThrow(/agent key/);
    }
    expect(start({ ownerToken: "owner", agentKeys: { key: "" } })).toThrow(/agent id/);
  });

  it("never names a credential in the error", () => {
    expect(start({ ownerToken: "sekret-value", agentKeys: { "sekret-value": "agent-a" } })).toThrow(expect.not.stringContaining("sekret") as unknown as Error);
  });

  it("refuses a route that does not say who may call it", async () => {
    const app = start(AUTH)();
    expect(() => app.get("/v1/new", async () => "open")).toThrow(/does not say who may call it/);
    await app.close();
  });
});
