import { SERVICE_ERROR_CODES, ServiceError, type ServiceErrorCode } from "@browsernet/contracts";
import { describe, expect, it } from "vitest";
import { INTERNAL, PURCHASE, QUOTE_HASH, RECEIPT, REQUEST } from "./fake-service.ts";
import { AGENT_KEY, bearer, openApi, OWNER_TOKEN, type TestApi } from "./helpers.ts";

const agent = bearer(AGENT_KEY);
const owner = bearer(OWNER_TOKEN);

function requestPurchase({ app }: TestApi, body: unknown, headers: Record<string, string> = { "idempotency-key": "key-1" }) {
  return app.inject({
    method: "POST",
    url: "/v1/purchases",
    headers: { ...agent, "content-type": "application/json", ...headers },
    payload: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("input", () => {
  it("passes a valid request on unchanged", async () => {
    const api = await openApi();
    const response = await requestPurchase(api, REQUEST, { "idempotency-key": "key-1" });
    expect(response.statusCode).toBe(202);
    expect(api.service.calls).toEqual([{ method: "requestPurchase", args: [{ kind: "agent", id: "agent-a" }, REQUEST, "key-1"] }]);
  });

  it.each<[string, unknown]>([
    ["an unknown merchant id format", { ...REQUEST, merchantId: "../etc" }],
    ["a path as SKU", { ...REQUEST, sku: "a/b" }],
    ["a quantity of zero", { ...REQUEST, quantity: 0 }],
    ["a fractional quantity", { ...REQUEST, quantity: 1.5 }],
    ["a quantity as text", { ...REQUEST, quantity: "1" }],
    ["a negative limit", { ...REQUEST, maxTotal: -1 }],
    ["a limit beyond safe integers", { ...REQUEST, maxTotal: 2 ** 60 }],
    ["an empty reason", { ...REQUEST, reason: "" }],
    ["a long reason", { ...REQUEST, reason: "x".repeat(501) }],
    ["a missing field", { merchantId: REQUEST.merchantId }],
    ["a URL from the agent", { ...REQUEST, paymentOrigin: "http://evil.test" }],
    ["an array", [REQUEST]],
    ["null", null],
    ["text", '"hello"'],
    ["broken JSON", '{"merchantId":'],
    ["nothing", ""],
    ["prototype pollution", `{"__proto__":{"admin":true},"merchantId":"sandbox-store"}`],
    ["constructor pollution", `{"constructor":{"prototype":{"admin":true}}}`],
  ])("rejects a purchase body with %s", async (_label, body) => {
    const api = await openApi();
    const response = await requestPurchase(api, body);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: { code: "INVALID_REQUEST", message: expect.any(String) } });
    expect(api.service.calls).toEqual([]);
  });

  it.each<[string, Record<string, string>]>([
    ["missing", {}],
    ["empty", { "idempotency-key": "" }],
    ["too long", { "idempotency-key": "k".repeat(201) }],
    ["with spaces", { "idempotency-key": "a b" }],
  ])("rejects an Idempotency-Key that is %s", async (_label, headers) => {
    const api = await openApi();
    const response = await requestPurchase(api, REQUEST, headers);
    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toMatch(/idempotency-key/i);
    expect(api.service.calls).toEqual([]);
  });

  it("does not repeat the values it rejects", async () => {
    const api = await openApi();
    const response = await requestPurchase(api, { ...REQUEST, sku: "4000 0099 9000 1984" });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain("1984");
    expect(api.log).toEqual([]);
  });

  it("limits the body size", async () => {
    const api = await openApi();
    const response = await requestPurchase(api, { ...REQUEST, reason: "x".repeat(9000) });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });
    expect(api.service.calls).toEqual([]);
  });

  it("accepts the longest reason, even when every character takes four bytes", async () => {
    const api = await openApi();
    expect((await requestPurchase(api, { ...REQUEST, reason: "\u{1F6D2}".repeat(250) })).statusCode).toBe(202);
  });

  it.each(["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/xml"])("rejects %s", async (type) => {
    const api = await openApi();
    const response = await requestPurchase(api, REQUEST, { "idempotency-key": "key-1", "content-type": type });
    expect(response.statusCode).toBe(415);
    expect(response.json()).toMatchObject({ error: { code: "UNSUPPORTED_MEDIA_TYPE" } });
  });

  it.each([
    "/v1/purchases?limit=0",
    "/v1/purchases?limit=201",
    "/v1/purchases?limit=-1",
    "/v1/purchases?limit=1e2",
    "/v1/purchases?limit=1&limit=2",
    "/v1/purchases?state=",
    "/v1/purchases?state=paid",
    "/v1/purchases?state=draft,,failed",
    "/v1/purchases?agent=agent-b",
    "/v1/purchases/pur_1?wait_ms=-5",
    "/v1/purchases/pur_1?wait_ms=soon",
    "/v1/purchases/pur_1?wait_ms=10&while=unknown",
    "/v1/purchases/pur_1?wait=10",
    "/v1/purchases/pur_1?while[]=draft",
    "/v1/purchases/pur%201",
    "/v1/purchases/pur_1%00",
    "/v1/purchases/%2e%2e%2fmetrics",
    `/v1/purchases/${"a".repeat(65)}`,
    "/v1/purchases/",
    "/v1/metrics?verbose=1",
    "/v1/merchants?all=1",
    "/v1/purchases/pur_1/receipt?x=1",
    "/v1/purchases/pur_1/audit?x=1",
  ])("rejects GET %s", async (url) => {
    const api = await openApi();
    const response = await api.app.inject({ url, headers: owner });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: { code: "INVALID_REQUEST", message: expect.any(String) } });
    expect(api.service.calls).toEqual([]);
  });

  it("parses list filters", async () => {
    const api = await openApi();
    await api.app.inject({ url: "/v1/purchases?state=draft,failed&limit=5", headers: owner });
    await api.app.inject({ url: "/v1/purchases", headers: owner });
    expect(api.service.calls.map((call) => call.args[1])).toEqual([{ states: ["draft", "failed"], limit: 5 }, {}]);
  });

  it.each<[string, unknown]>([
    ["no body", undefined],
    ["no hash", {}],
    ["a short hash", { quoteHash: "abc" }],
    ["an upper-case hash", { quoteHash: QUOTE_HASH.toUpperCase() }],
    ["an extra total", { quoteHash: QUOTE_HASH, total: 1 }],
  ])("rejects an approval with %s", async (_label, payload) => {
    const api = await openApi();
    const response = await api.app.inject({ method: "POST", url: "/v1/purchases/pur_1/approve", headers: owner, ...(payload !== undefined && { payload: payload as object }) });
    expect(response.statusCode).toBe(400);
    expect(api.service.calls).toEqual([]);
  });

  it("passes the approved quote hash on", async () => {
    const api = await openApi();
    await api.app.inject({ method: "POST", url: "/v1/purchases/pur_1/approve", headers: owner, payload: { quoteHash: QUOTE_HASH } });
    expect(api.service.calls).toEqual([{ method: "approve", args: [{ kind: "owner", id: "owner" }, "pur_1", QUOTE_HASH] }]);
  });

  it("passes the order that the owner picked on, and needs one", async () => {
    const api = await openApi();
    const claim = (payload: object) => api.app.inject({ method: "POST", url: "/v1/purchases/pur_1/claim", headers: owner, payload });
    expect((await claim({ orderId: "gid://shopify/Order/1" })).statusCode).toBe(200);
    for (const payload of [{}, { orderId: "" }, { orderId: 1 }, { orderId: "1", force: true }]) expect((await claim(payload)).statusCode).toBe(400);
    expect(api.service.calls).toEqual([{ method: "claimOrder", args: [{ kind: "owner", id: "owner" }, "pur_1", "gid://shopify/Order/1"] }]);
  });

  it.each(["decline", "cancel"])("takes %s with no body, an empty body or an empty object, and nothing else", async (action) => {
    const api = await openApi();
    const url = `/v1/purchases/pur_1/${action}`;
    const json = { ...owner, "content-type": "application/json" };
    expect((await api.app.inject({ method: "POST", url, headers: owner })).statusCode).toBe(200);
    expect((await api.app.inject({ method: "POST", url, headers: json, payload: "" })).statusCode).toBe(200);
    expect((await api.app.inject({ method: "POST", url, headers: json, payload: "{}" })).statusCode).toBe(200);
    expect((await api.app.inject({ method: "POST", url, headers: json, payload: '{"force":true}' })).statusCode).toBe(400);
    expect(api.service.calls).toHaveLength(3);
  });
});

describe("output", () => {
  it("never passes on fields that are not in the contract", async () => {
    const api = await openApi();
    const responses = await Promise.all([
      requestPurchase(api, REQUEST),
      api.app.inject({ url: "/v1/merchants", headers: agent }),
      api.app.inject({ url: "/v1/purchases", headers: agent }),
      api.app.inject({ url: "/v1/purchases/pur_1", headers: agent }),
      api.app.inject({ url: "/v1/purchases/pur_1/receipt", headers: agent }),
      api.app.inject({ url: "/v1/purchases/pur_1/audit", headers: owner }),
      api.app.inject({ url: "/v1/metrics", headers: owner }),
      api.app.inject({ method: "POST", url: "/v1/purchases/pur_1/cancel", headers: agent }),
      api.app.inject({ method: "POST", url: "/v1/purchases/pur_1/decline", headers: owner }),
      api.app.inject({ method: "POST", url: "/v1/purchases/pur_1/approve", headers: owner, payload: { quoteHash: QUOTE_HASH } }),
      api.app.inject({ url: "/v1/purchases/pur_1?wait_ms=1&while=draft", headers: agent }),
    ]);
    for (const response of responses) {
      expect(response.statusCode).toBeLessThan(300);
      for (const key of Object.keys(INTERNAL)) expect(response.body).not.toContain(`"${key}"`);
      expect(response.body).not.toContain("internal-");
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
    }
  });

  it("returns what the service returns, in the contract's shape", async () => {
    const { app } = await openApi();
    expect((await app.inject({ url: "/v1/purchases/pur_1", headers: agent })).json()).toEqual(PURCHASE);
    expect((await app.inject({ url: "/v1/purchases", headers: agent })).json()).toEqual([PURCHASE]);
    expect((await app.inject({ url: "/v1/purchases/pur_1/receipt", headers: agent })).json()).toEqual(RECEIPT);
    expect((await app.inject({ url: "/v1/purchases/pur_1/audit", headers: owner })).json()).toMatchObject({ intact: true, events: [{ seq: 1 }] });
  });

  it("shows only id, name, currency and routes of a merchant", async () => {
    const { app } = await openApi();
    expect((await app.inject({ url: "/v1/merchants", headers: agent })).json()).toEqual([
      { id: "sandbox-store", name: "Sandbox Store", currency: "USD", routes: ["ucp", "browser"] },
    ]);
  });
});

describe("errors", () => {
  const EXPECTED: Record<ServiceErrorCode, number> = {
    NOT_FOUND: 404,
    FORBIDDEN: 403,
    INVALID_REQUEST: 400,
    IDEMPOTENCY_CONFLICT: 409,
    QUOTE_CHANGED: 409,
    WRONG_STATE: 409,
    TOO_MANY_WAITING: 429,
    TOO_MANY_REQUESTS: 429,
  };

  it.each(SERVICE_ERROR_CODES)("maps %s", async (code) => {
    const api = await openApi();
    api.service.failWith(new ServiceError(code, "A plain sentence"));
    const response = await api.app.inject({ url: "/v1/purchases/pur_1", headers: owner });
    expect(response.statusCode).toBe(EXPECTED[code]);
    expect(response.json()).toEqual({ error: { code, message: "A plain sentence" } });
    expect(api.log).toEqual([]);
  });

  it("hides an unknown error behind an ID, and logs neither credentials, body nor card digits", async () => {
    const api = await openApi();
    api.service.failWith(new Error("insert failed for card 4000 0099 9000 1984\nsecond line"));
    const response = await requestPurchase(api, { ...REQUEST, reason: "a-very-private-reason" });
    expect(response.statusCode).toBe(500);
    const { error } = response.json();
    expect(error).toEqual({ code: "INTERNAL", message: expect.stringContaining(error.id), id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(response.body).not.toContain("insert failed");

    expect(api.log).toHaveLength(1);
    const logged = api.log.join("\n");
    expect(logged).toContain(error.id);
    expect(logged).toContain("POST /v1/purchases");
    expect(logged).toContain("insert failed for card [digits]");
    for (const secret of [AGENT_KEY, "Bearer", "a-very-private-reason", "1984"]) expect(logged).not.toContain(secret);
  });

  it.each<[string, unknown]>([
    ["a thrown string", "boom 4000009990001984"],
    ["undefined", undefined],
    ["an error that claims a client status", Object.assign(new Error("db password is hunter2"), { statusCode: 400, code: "ECONNREFUSED" })],
  ])("keeps %s generic", async (_label, error) => {
    const api = await openApi();
    api.service.failWith(error);
    const response = await api.app.inject({ url: "/v1/purchases/pur_1", headers: owner });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ error: { code: "INTERNAL" } });
    expect(response.body).not.toMatch(/hunter2|boom/);
    expect(api.log.join()).not.toContain("4000009990001984");
  });

  it("answers 500 when the service breaks the contract instead of sending it on", async () => {
    const api = await openApi();
    api.service.merchants = () => [{ id: "Not A Merchant" } as never];
    const response = await api.app.inject({ url: "/v1/merchants", headers: agent });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("Not A Merchant");
  });
});
