import { inspect } from "node:util";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  canTransition,
  createCredentialHandle,
  formatMoney,
  isTerminal,
  OriginSchema,
  parseDisplayedMoney,
  PURCHASE_STATES,
  PurchaseRequestSchema,
  quoteHash,
  SCENARIOS,
  Secret,
  TRANSITIONS,
  type Quote,
} from "../src/index.ts";

const quote: Quote = {
  merchantId: "sandbox",
  merchantOrigin: "http://localhost:4300",
  route: "ucp",
  lines: [{ sku: "BN-OK", title: "Set", quantity: 1, unitPrice: 4200 }],
  totals: { subtotal: 4200, shipping: 500, tax: 336, discount: 0, total: 5036 },
  currency: "USD",
  quotedAt: "2026-12-21T12:00:00.000Z",
  expiresAt: "2026-12-21T12:15:00.000Z",
};

describe("money", () => {
  it("round-trips every displayed amount", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000_000_00 }), fc.constantFrom("USD", "JPY", "KWD"), (amount, currency) => {
        const shown = currency === "USD" ? formatMoney(amount, currency) : `${currency} ${formatMoney(amount, currency).replace(/^[^\d]+/, "")}`;
        expect(parseDisplayedMoney(shown, currency)).toBe(amount);
      }),
    );
  });

  it("knows the currencies without cents, which Shopify counts in whole units", () => {
    expect(formatMoney(1_992, "ISK").replace(/\u00a0/g, " ")).toBe("ISK 1,992");
    expect(formatMoney(1_992, "KWD").replace(/\u00a0/g, " ")).toBe("KWD 1.992");
  });

  it.each(["", "free", "$12.5", "$1,20.00", "12.00 EUR", "$-5.00", "from $12.00", "$12.00 $13.00", "1e3", "$1.234,00"])("refuses %j", (text) => {
    expect(parseDisplayedMoney(text, "USD")).toBeNull();
  });
});

describe("Secret", () => {
  it("never prints its value", () => {
    const secret = new Secret("4000009990001984");
    const printed = [String(secret), `${secret}`, JSON.stringify({ secret }), inspect({ deep: { secret } }, { depth: 9, showHidden: true })].join();
    expect(printed).not.toContain("1984");
    expect(secret.reveal()).toBe("4000009990001984");
  });

  it("hands the card out once, even to concurrent callers", async () => {
    const card = { number: new Secret("4"), cvc: new Secret("1"), expMonth: 1, expYear: 2030, name: "A", postalCode: "1" };
    const handle = createCredentialHandle({ brand: "visa", last4: "1984" }, async () => card);
    const results = await Promise.allSettled([handle.use(async () => 1), handle.use(async () => 2)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });
});

describe("states", () => {
  it("only lets submitted follow paying, so the durable record always precedes the submission", () => {
    expect(PURCHASE_STATES.filter((s) => canTransition(s, "submitted"))).toEqual(["paying"]);
  });

  it("never returns to a payable state after submission", () => {
    const reachable = new Set<string>();
    const walk = (state: (typeof PURCHASE_STATES)[number]) => {
      for (const next of TRANSITIONS[state]) if (!reachable.has(next)) (reachable.add(next), walk(next));
    };
    walk("submitted");
    for (const state of ["draft", "quoted", "awaiting_approval", "approved", "paying", "submitted"]) expect(reachable.has(state)).toBe(false);
  });

  it("cannot pay without an approval", () => {
    expect(PURCHASE_STATES.filter((s) => canTransition(s, "paying"))).toEqual(["approved"]);
    expect(PURCHASE_STATES.filter((s) => canTransition(s, "approved"))).toEqual(["awaiting_approval"]);
    expect(PURCHASE_STATES.filter(isTerminal)).toEqual(["cancelled", "failed"]);
    // Called off by the owner, but maybe paid by them a moment before.
    expect(TRANSITIONS.abandoned).toEqual(["confirmed", "cancelled"]);
  });
});

describe("entities", () => {
  it("hashes a quote independently of key order and changes with any field", () => {
    const reordered = Object.fromEntries(Object.entries(quote).reverse()) as Quote;
    expect(quoteHash(reordered)).toBe(quoteHash(quote));
    expect(quoteHash({ ...quote, totals: { ...quote.totals, total: 5037 } })).not.toBe(quoteHash(quote));
  });

  it.each([
    ["https://shop.example", true],
    ["http://localhost:4300", true],
    ["http://shop.example", false],
    ["https://shop.example/", false],
    ["https://shop.example/pay", false],
    ["https://*.example", false],
    ["https://10.0.0.1", false],
    ["javascript:alert(1)", false],
  ])("origin %s valid=%s", (origin, valid) => {
    expect(OriginSchema.safeParse(origin).success).toBe(valid);
  });

  it("rejects agent-supplied fields outside the request", () => {
    const base = { merchantId: "sandbox", sku: "BN-OK", quantity: 1, maxTotal: 9000, reason: "gift" };
    expect(PurchaseRequestSchema.safeParse(base).success).toBe(true);
    expect(PurchaseRequestSchema.safeParse({ ...base, checkoutUrl: "https://evil.example" }).success).toBe(false);
  });

  it("has unique scenario SKUs", () => {
    expect(new Set(SCENARIOS.map((s) => s.sku)).size).toBe(SCENARIOS.length);
  });
});
