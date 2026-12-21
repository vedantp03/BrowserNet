import { describe, expect, it } from "vitest";
import { createApi } from "../src/api.ts";
import { createFakeService, QUOTE_HASH, REQUEST } from "./fake-service.ts";
import { AGENT_KEY, AUTH, bearer, openApi, OWNER_TOKEN, type TestApi } from "./helpers.ts";

type Method = "GET" | "POST";
interface Route {
  method: Method;
  path: string;
  pattern: string;
  agent: number;
  owner: number;
  body?: Record<string, unknown>;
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
];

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
    const { app } = openApi();
    await app.ready();
    const expected = [...ROUTES.map((route) => `${route.method} ${route.pattern}`), "GET /healthz"];
    expect(registeredRoutes(app.printRoutes({ commonPrefix: false })).toSorted()).toEqual(expected.toSorted());
  });

  for (const route of ROUTES) {
    const name = `${route.method} ${route.pattern}`;

    it.each(NOT_CREDENTIALS)(`${name} is 401 with %s, and the service is not called`, async (_label, headers) => {
      const api = openApi();
      const response = await send(api, route, headers);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: { code: "UNAUTHORIZED", message: expect.any(String) } });
      expect(response.headers["www-authenticate"]).toBe("Bearer");
      expect(api.service.calls).toEqual([]);
    });

    it(`${name} is ${route.agent} for an agent and ${route.owner} for the owner`, async () => {
      for (const [token, status] of [[AGENT_KEY, route.agent], [OWNER_TOKEN, route.owner]] as const) {
        const api = openApi();
        const response = await send(api, route, bearer(token));
        expect(response.statusCode).toBe(status);
        if (status === 403) {
          expect(response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
          expect(api.service.calls).toEqual([]);
        } else {
          expect(api.service.calls).toHaveLength(1);
        }
      }
    });
  }

  it("serves /healthz to anyone", async () => {
    const { app } = openApi();
    const response = await app.inject("/healthz");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
  });

  it("needs a credential even to learn that an address does not exist", async () => {
    const { app } = openApi();
    for (const url of ["/", "/v1", "/v1/purchases/pur_1/approve/", "//v1/metrics", "/V1/metrics", "/healthz/x"]) {
      expect((await app.inject(url)).statusCode, url).toBe(401);
      const known = await app.inject({ url, headers: bearer(OWNER_TOKEN) });
      expect(known.statusCode, url).toBe(404);
      expect(known.json()).toEqual({ error: { code: "NOT_FOUND", message: expect.any(String) } });
    }
  });

  it("does not answer other methods on known addresses", async () => {
    const { app, service } = openApi();
    for (const method of ["PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const) {
      expect((await app.inject({ method, url: "/v1/purchases/pur_1" })).statusCode, method).toBe(401);
      expect((await app.inject({ method, url: "/v1/purchases/pur_1", headers: bearer(OWNER_TOKEN) })).statusCode, method).toBe(404);
    }
    expect(service.calls).toEqual([]);
  });

  it("passes on the identity that belongs to the key and ignores identities in the request", async () => {
    const api = openApi();
    const spoof = { "x-agent-id": "agent-b", "x-forwarded-user": "owner", "x-actor-kind": "owner" };
    await api.app.inject({ url: "/v1/purchases", headers: { ...bearer(AGENT_KEY), ...spoof } });
    await api.app.inject({ url: "/v1/purchases", headers: { authorization: `bearer ${OWNER_TOKEN}` } });
    expect(api.service.calls.map((call) => call.args[0])).toEqual([
      { kind: "agent", id: "agent-a" },
      { kind: "owner", id: "owner" },
    ]);
  });

  it("answers a malformed address without calling the service", async () => {
    const { app, service } = openApi();
    for (const [url, status] of [["/v1/purchases/%zz", 400], [`/v1/purchases/${"a".repeat(101)}`, 414]] as const) {
      const response = await app.inject(url);
      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual({ error: { code: "INVALID_REQUEST", message: "The request is not valid" } });
    }
    expect(service.calls).toEqual([]);
  });

  it("checks the credential before it reads the body", async () => {
    const { app } = openApi();
    const response = await app.inject({
      method: "POST",
      url: "/v1/purchases",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ reason: "x".repeat(100_000) }),
    });
    expect(response.statusCode).toBe(401);
  });
});

describe("startup checks", () => {
  const service = createFakeService();
  const start = (auth: Parameters<typeof createApi>[0]["auth"]) => () => createApi({ service, auth });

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
    const app = createApi({ service, auth: AUTH });
    expect(() => app.get("/v1/new", async () => "open")).toThrow(/does not say who may call it/);
    await app.close();
  });
});
