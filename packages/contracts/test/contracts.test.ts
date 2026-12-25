import { inspect } from "node:util";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentNameSchema,
  canTransition,
  createCredentialHandle,
  folderFor,
  formatMoney,
  isTerminal,
  OriginSchema,
  parseDisplayedMoney,
  PURCHASE_STATES,
  PurchaseRequestSchema,
  quoteHash,
  replaceUnseen,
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

  it("names an agent with one line that people can see", () => {
    for (const name of ["Claude", "  Claude Code  ", "Mein Agent für Schuhe", "買い物", "R2-D2 🛒", "My cook \u{1f469}\u200d\u{1f373}", "\u2764\ufe0f"]) expect(AgentNameSchema.safeParse(name).success, name).toBe(true);
    for (const name of ["", "   ", "\u2800", "\u3164\u3164", "\uffa0", "a\u034fb", "a\ufe0f", "a\nb", "a\u202eb", "\u{e0100}", "a".repeat(61)]) expect(AgentNameSchema.safeParse(name).success, JSON.stringify(name)).toBe(false);
  });

  it("takes out what nobody sees, and leaves emoji whole", () => {
    const emoji = ["\u2764\ufe0f", "\u{1f469}\u200d\u{1f373}", "\u{1f937}\u{1f3fd}\u200d\u2640\ufe0f", "\u{1f3f3}\ufe0f\u200d\u{1f308}", "1\ufe0f\u20e3", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}", "\u{1f1fa}\u{1f1f8}", "\u{1f600}\u{1f600}"];
    for (const by of ["", " "] as const) for (const one of emoji) expect(replaceUnseen(`a${one}b`, by)).toBe(`a${one}b`);
    // None of them hides anything, not even right after an emoji or between two that need no joiner.
    for (const hidden of ["\u200d", "\ufe0f\ufe0f", "\u200b\u200d", "\u{e0041}", "\u202e", "\n"]) expect(replaceUnseen(`4${hidden}0`, "")).toBe("40");
    expect(replaceUnseen(`\u{1f600}\ufe0f${"\ufe0f".repeat(9)}\u200d.`, "")).toBe("\u{1f600}\ufe0f.");
    expect(replaceUnseen("a\u2800\u3164\u200bb", " ")).toBe("a b");
    for (const part of ["\u{1f600}\u200d", "\u200d", "1\ufe0f", "\u{1f600}\u{1f3fd}\ufe0f"]) replaceUnseen(part.repeat(200_000), "");
  });

  it("has a folder for every BrowserNet that is one below its own", () => {
    const folders = ["https://browsernet.example/mcp", "http://localhost:4100", "http://[::1]:80", "https://..", "https://."].map(folderFor);
    expect(folders).toEqual(["browsernet.example", "localhost_4100", "___1_", "_", "_"]);
  });

  it("has unique scenario SKUs", () => {
    expect(new Set(SCENARIOS.map((s) => s.sku)).size).toBe(SCENARIOS.length);
  });
});
