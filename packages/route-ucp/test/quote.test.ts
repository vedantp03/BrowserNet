import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BROWSERNET_USER_AGENT, QuoteSchema, type FailureCode } from "@browsernet/contracts";
import { drop, hang, json, line, problem, raw, redirect, startFakeMerchant, totals, VERSION, type FakeMerchant, type Step } from "./fake-merchant.ts";
import { buyer, createContext, createFastRoute, failingFetch } from "./helpers.ts";

let fake: FakeMerchant;
beforeEach(async () => {
  fake = await startFakeMerchant();
});
afterEach(async () => {
  await fake.close();
});

const quote = (overrides = {}, options = {}) => createFastRoute(options).quote(createContext(fake.merchant, overrides));
const failure = (code: FailureCode, extra = {}) => ({ kind: "failed", failure: expect.objectContaining({ code, ...extra }) });
/** The merchant answers the address update with this checkout. */
const readyWith = (changes: object): Step => () => {
  fake.becomeReady();
  return fake.view(changes);
};

describe("a quote", () => {
  it("reads lines and totals from the update that made the checkout payable", async () => {
    const result = await quote();
    expect(result).toMatchObject({
      kind: "quoted",
      quote: {
        merchantId: "fake-store",
        merchantOrigin: fake.origin,
        route: "ucp",
        lines: [{ sku: "SKU-1", title: "Ceramic mug", quantity: 1, unitPrice: 4200 }],
        totals: { subtotal: 4200, shipping: 500, tax: 336, discount: 0, total: 5036 },
        currency: "USD",
      },
      routeState: { sessionId: "chk_one", endpoint: `${fake.origin}/ucp` },
    });
    if (result.kind === "quoted") QuoteSchema.parse(result.quote);
    // A Get Checkout would count as a second view of a payable checkout.
    expect(fake.requests.map(({ operation }) => operation)).toEqual(["profile", "create", "update"]);
  });

  it("discloses the agent on every request and gives every write its own idempotency key", async () => {
    await quote();
    for (const { headers } of fake.requests) {
      expect(headers["user-agent"]).toBe(BROWSERNET_USER_AGENT);
      expect(headers["ucp-agent"]).toMatch(/^profile="https:\/\/[^"]+\/\.well-known\/ucp"$/);
    }
    const keys = fake.requests.filter(({ method }) => method !== "GET").map(({ headers }) => headers["idempotency-key"]);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key).toMatch(/^[a-z]{40}$/);
  });

  it("sends the item first, and the buyer and address only once the merchant can sell it", async () => {
    await quote();
    expect(JSON.parse(fake.sent("create")[0]?.body ?? "")).toEqual({ line_items: [{ item: { id: "SKU-1" }, quantity: 1 }] });
    expect(JSON.parse(fake.sent("update")[0]?.body ?? "")).toEqual({
      buyer: { email: "ada@example.com", first_name: "Ada", last_name: "Lovelace", phone_number: "+15555550100" },
      line_items: [{ id: "li_1", item: { id: "SKU-1" }, quantity: 1 }],
      fulfillment: {
        methods: [
          {
            type: "shipping",
            destinations: [
              {
                first_name: "Ada",
                last_name: "Lovelace",
                street_address: "1 Main St",
                extended_address: "Apt 2",
                address_locality: "Springfield",
                address_region: "IL",
                postal_code: "62701",
                address_country: "US",
              },
            ],
          },
        ],
      },
    });
  });

  it.each([
    ["+44 20 7946 0958", "GB", "+442079460958"],
    ["055-555-0100", "US", undefined],
    ["1-212-555-0100", "US", "+12125550100"],
    ["020 7946 0958", "GB", undefined],
  ])("sends phone %s from %s as %s", async (phone, country, expected) => {
    await quote({ buyer: { ...buyer, phone, address: { ...buyer.address, country } } });
    const body = JSON.parse(fake.sent("update")[0]?.body ?? "") as { buyer: { phone_number?: string } };
    expect(body.buyer.phone_number).toBe(expected);
  });

  it("picks the destination and the cheapest delivery when nothing is selected", async () => {
    const method = {
      id: "shipping_1",
      type: "shipping",
      line_item_ids: ["li_1"],
      destinations: [{ id: "dest_9", street_address: "1 Main St", postal_code: "62701" }],
      groups: [
        {
          id: "package_1",
          options: [
            { id: "express", totals: [{ type: "total", amount: 1400 }] },
            { id: "mystery" },
            { id: "standard", totals: [{ type: "total", amount: 500 }] },
          ],
        },
      ],
    };
    fake.next("update", () => fake.view({ fulfillment: { methods: [{ type: "pickup", id: "p" }, method] }, messages: [problem("missing")] }));
    expect(await quote()).toMatchObject({ kind: "quoted", quote: { totals: { shipping: 500 } } });
    const [, second] = fake.sent("update").map(({ body }) => JSON.parse(body) as Record<string, unknown>);
    expect(second).toMatchObject({
      buyer: { email: "ada@example.com" },
      line_items: [{ id: "li_1", item: { id: "SKU-1" }, quantity: 1 }],
      fulfillment: {
        methods: [
          {
            id: "shipping_1",
            selected_destination_id: "dest_9",
            destinations: [{ id: "dest_9", street_address: "1 Main St", address_country: "US" }],
            groups: [{ id: "package_1", selected_option_id: "standard" }],
          },
        ],
      },
    });
  });

  it("gives up on a merchant that keeps ignoring the selection", async () => {
    const groups = [{ id: "g", options: [{ id: "standard", totals: [{ type: "total", amount: 500 }] }] }];
    fake.always("update", () => fake.view({ fulfillment: { methods: [{ id: "m", type: "shipping", groups }] } }));
    expect(await quote()).toEqual(failure("MERCHANT_ERROR"));
    expect(fake.sent("update")).toHaveLength(5);
  });

  it("ends when the checkout does, if that is sooner", async () => {
    const soon = new Date(Date.now() + 60_000).toISOString();
    fake.next("update", readyWith({ expires_at: soon }));
    expect(await quote()).toMatchObject({ quote: { expiresAt: soon } });
    fake.next("update", readyWith({ expires_at: "2020-01-01T00:00:00Z" }));
    expect(await quote()).toEqual(failure("QUOTE_EXPIRED"));
  });

  it("cleans and shortens titles", async () => {
    fake.next("update", readyWith({ line_items: [line({ title: `\u202eMug\u0000\n <b>${"x".repeat(300)}` })] }));
    const result = await quote();
    const title = result.kind === "quoted" ? result.quote.lines[0]?.title : undefined;
    expect(title).toMatch(/^Mug <b>x+$/);
    expect(title).toHaveLength(200);
  });

  it("ignores unknown messages and fields, and notes warnings by code only", async () => {
    const messages = [{ type: "info", content: "hi", code: 7 }, { type: "sparkle" }, { type: "warning", code: "final_sale", content: "secret text" }];
    fake.next("update", readyWith({ messages, surprise: { deep: [1] } }));
    const context = createContext(fake.merchant);
    expect(await createFastRoute().quote(context)).toMatchObject({ kind: "quoted" });
    expect(context.notes).toEqual([{ type: "ucp.merchant_warnings", data: { codes: ["final_sale"] } }]);
  });

  it("does not go on when a disclosure has to be shown next to the item", async () => {
    const messages = [{ type: "warning", code: "prop65", content: "Cancer", presentation: "disclosure" }];
    fake.next("update", readyWith({ messages, continue_url: `${fake.origin}/checkout/chk_one` }));
    expect(await quote()).toEqual(failure("MERCHANT_ERROR", { continueUrl: `${fake.origin}/checkout/chk_one` }));
  });
});

describe("discovery", () => {
  const profileWith = (change: (ucp: ReturnType<FakeMerchant["profile"]>["ucp"]) => object): Step => () => ({ ucp: { ...fake.profile().ucp, ...change(fake.profile().ucp) } });

  it.each<[string, () => Step]>([
    ["404", () => json({ code: "not_found" }, 404)],
    ["a web page for every path", () => raw("<html></html>", "text/html")],
    ["no shopping service", () => profileWith(() => ({ services: {} }))],
    ["no REST transport", () => profileWith(() => ({ services: { "dev.ucp.shopping": [{ version: VERSION, transport: "mcp" }] } }))],
    ["no checkout capability", () => profileWith(() => ({ capabilities: { "dev.ucp.shopping.cart": [{ version: VERSION }] } }))],
    ["another protocol version", () => profileWith(() => ({ capabilities: { "dev.ucp.shopping.checkout": [{ version: "2027-01-01" }] } }))],
    [
      "an endpoint on another origin",
      () => profileWith(() => ({ services: { "dev.ucp.shopping": [{ version: VERSION, transport: "rest", endpoint: `${fake.elsewhere}/ucp` }] } })),
    ],
    ["a redirect to another origin", () => redirect(`${fake.elsewhere}/.well-known/ucp`)],
  ])("is unsupported with %s", async (_name, step) => {
    fake.next("profile", step());
    expect(await quote()).toMatchObject({ kind: "unsupported" });
    expect(fake.requests).toHaveLength(1);
  });

  it("follows a redirect on the same origin", async () => {
    fake.next("profile", redirect("/.well-known/ucp"));
    expect(await quote()).toMatchObject({ kind: "quoted" });
  });

  it.each<[string, Step, FailureCode]>([
    ["403", json({}, 403), "AGENT_REFUSED"],
    ["500", json({}, 500), "MERCHANT_ERROR"],
    ["a dropped connection", drop, "MERCHANT_ERROR"],
    ["malformed JSON", raw("{", "application/json"), "PROTOCOL_ERROR"],
    ["JSON that is not a profile", json({ hello: 1 }), "PROTOCOL_ERROR"],
  ])("fails on %s", async (_name, step, code) => {
    fake.next("profile", step);
    expect(await quote()).toEqual(failure(code));
  });
});

describe("a merchant that will not sell", () => {
  const envelope = (code: string, extra = {}) => json({ ucp: { version: "2026-01-11", status: "error" }, messages: [problem(code, "unrecoverable")], ...extra });

  it.each<[string, () => Step, FailureCode, object?]>([
    ["out of stock without a checkout", () => envelope("out_of_stock", { continue_url: `${fake.origin}/` }), "OUT_OF_STOCK", { continueUrl: "http" }],
    ["an unavailable item", () => envelope("item_unavailable"), "OUT_OF_STOCK"],
    ["an unknown error", () => envelope("solar_flare"), "MERCHANT_ERROR"],
    ["403", () => json({ code: "agent_not_allowed", content: "no bots" }, 403), "AGENT_REFUSED"],
    ["403 with a web page", () => raw("<h1>Forbidden</h1>", "text/html", 403), "AGENT_REFUSED"],
    ["401", () => json({}, 401), "LOGIN_REQUIRED"],
    ["429", () => json({}, 429), "MERCHANT_ERROR"],
    ["503", () => json({}, 503), "MERCHANT_ERROR"],
    ["a required login", () => () => fake.view({ status: "requires_escalation", messages: [problem("login_required", "requires_buyer_input")] }), "LOGIN_REQUIRED"],
    ["a challenge", () => () => fake.view({ status: "requires_escalation", messages: [problem("verification_required", "requires_buyer_input")] }), "BOT_CHALLENGE"],
    ["an unknown demand", () => () => fake.view({ status: "requires_escalation", messages: [problem("age_check", "requires_buyer_input")] }), "MERCHANT_ERROR"],
    ["a canceled checkout", () => () => fake.view({ status: "canceled", messages: [] }), "QUOTE_EXPIRED"],
    ["a checkout that is already completed", () => () => fake.view({ status: "completed" }), "PROTOCOL_ERROR"],
  ])("reports %s", async (_name, step, code) => {
    fake.next("create", step());
    expect(await quote()).toEqual(failure(code));
    expect(fake.sent("update")).toHaveLength(0);
  });

  it("reports a problem that the buyer details did not solve", async () => {
    fake.next("update", () => fake.view({ messages: [problem("address_undeliverable")] }));
    const result = await quote();
    expect(result).toEqual(failure("MERCHANT_ERROR", { message: expect.stringContaining("address_undeliverable") }));
  });

  it("passes on a continue_url only when it is on the merchant's origin", async () => {
    const escalate = (url: string): Step => () => fake.view({ status: "requires_escalation", messages: [problem("age_check")], continue_url: url });
    for (const url of ["https://evil.example/checkout", "javascript:alert(1)", "not a url", `${fake.origin.replace("//", "//user:pw@")}/x`]) {
      fake.next("create", escalate(url));
      const result = await quote();
      expect(result).toEqual(failure("MERCHANT_ERROR"));
      expect(JSON.stringify(result)).not.toContain("continueUrl");
    }
    fake.next("create", escalate(`${fake.origin}/checkout/1`));
    expect(await quote()).toEqual(failure("MERCHANT_ERROR", { continueUrl: `${fake.origin}/checkout/1` }));
  });

  it("is unsupported when no payment handler is one we know", async () => {
    delete fake.handlers["dev.browsernet.sandbox_card"];
    expect(await quote()).toMatchObject({ kind: "unsupported" });
  });
});

describe("strict mapping", () => {
  const entry = (type: string, amount: unknown) => ({ type, amount, display_text: type });

  it.each<[string, object]>([
    ["no total", { totals: totals().filter(({ type }) => type !== "total") }],
    ["no subtotal", { totals: totals().filter(({ type }) => type !== "subtotal") }],
    ["two totals", { totals: [...totals(), entry("total", 5036)] }],
    ["totals that do not add up", { totals: totals({ total: 5035 }) }],
    ["totals missing altogether", { totals: undefined }],
    ["a fractional amount", { totals: totals({ tax: 336.5 }) }],
    ["an amount as text", { totals: [...totals(), entry("fee", "0")] }],
    ["a negative charge", { totals: totals({ fulfillment: -500 }) }],
    ["an unknown charge", { totals: [...totals({ total: 5136 }), entry("mystery", 100)] }],
    ["an unknown credit", { totals: [...totals({ total: 4936 }), entry("account_credit", -100)] }],
    ["a subtotal that differs from the items", { line_items: [line({ price: 4100 })] }],
    ["no items", { line_items: [] }],
    ["an item without a price", { line_items: [{ ...line(), item: { id: "SKU-1", title: "Mug" } }] }],
    ["zero of an item", { line_items: [line({ quantity: 0 })] }],
    ["an item sold by weight", { line_items: [line({ item: { quantity_unit: { unit: "KGM", scale: 2 } } })] }],
    ["a malformed currency", { currency: "usd" }],
    ["another currency", { currency: "CAD" }],
    ["malformed delivery data", { fulfillment: { methods: "fast" } }],
  ])("refuses %s", async (_name, changes) => {
    fake.next("update", readyWith(changes));
    expect(await quote()).toEqual(failure("PROTOCOL_ERROR"));
  });

  it("accepts discounts with either sign, repeated taxes, fees and an explicit each", async () => {
    const entries = [entry("subtotal", 8400), entry("items_discount", -400), entry("discount", 100), entry("fulfillment", 500), entry("fee", 250)];
    fake.next("update", readyWith({
      line_items: [line({ quantity: 2, item: { quantity_unit: { unit: "C62", display_text: "each" } } })],
      totals: [...entries, entry("tax", 300), entry("tax", 36), entry("gift_wrap", 0), entry("total", 8986)],
    }));
    expect(await quote()).toMatchObject({ quote: { totals: { subtotal: 8400, shipping: 750, tax: 336, discount: 500, total: 8986 } } });
  });
});

describe("a transport problem before anything is paid", () => {
  it.each<[string, () => Step, FailureCode]>([
    ["a dropped connection", () => drop, "MERCHANT_ERROR"],
    ["malformed JSON", () => raw('{"id":', "application/json"), "PROTOCOL_ERROR"],
    ["the wrong content type", () => raw(JSON.stringify(fake.view()), "text/plain"), "PROTOCOL_ERROR"],
    ["a huge body", () => json({ ...fake.view(), padding: "x".repeat(1_100_000) }), "PROTOCOL_ERROR"],
    [
      "a huge body of unknown length",
      () => ({ reply }) => {
        reply.hijack();
        reply.raw.writeHead(200, { "content-type": "application/json" });
        const push = () => {
          while (!reply.raw.destroyed) if (!reply.raw.write("x".repeat(65_536))) return void reply.raw.once("drain", push);
        };
        push();
      },
      "PROTOCOL_ERROR",
    ],
    ["a redirect", () => redirect(`${fake.origin}/ucp/checkout-sessions`), "PROTOCOL_ERROR"],
    ["JSON that is not a checkout", () => json({ ok: true }), "PROTOCOL_ERROR"],
    ["an unknown status", () => () => fake.view({ status: "vibing" }), "PROTOCOL_ERROR"],
  ])("reports %s", async (_name, step, code) => {
    fake.next("create", step());
    expect(await quote()).toEqual(failure(code));
    expect(fake.sent("create")).toHaveLength(1);
  });

  it.each([
    ["discovery", /^\/\.well-known\/ucp$/],
    ["create", /\/checkout-sessions$/],
    ["update", /\/checkout-sessions\/[^/]+$/],
  ])("tries %s again when no connection was made", async (_name, path) => {
    const network = failingFetch(path, 1);
    expect(await quote({}, { fetch: network.fetch })).toMatchObject({ kind: "quoted" });
    expect(network.tries()).toBeGreaterThan(1);
    expect(fake.sent("create")).toHaveLength(1);
  });

  it("refuses the state of another checkout", async () => {
    fake.next("update", readyWith({ id: "chk_other" }));
    expect(await quote()).toEqual(failure("PROTOCOL_ERROR"));
  });

  it("times out on its own", async () => {
    fake.next("create", hang);
    expect(await quote({}, { timing: { requestTimeoutMs: 40 } })).toEqual(failure("MERCHANT_ERROR"));
  });

  it("stops when the caller aborts, and tells a timeout from a shutdown", async () => {
    const shutdown = new AbortController();
    fake.next("create", (context) => {
      shutdown.abort();
      return hang(context);
    });
    expect(await quote({ signal: shutdown.signal })).toEqual(failure("CHECKOUT_INTERRUPTED"));
    fake.next("create", hang);
    expect(await quote({ signal: AbortSignal.timeout(40) })).toEqual(failure("CHECKOUT_TIMEOUT"));
  });
});
