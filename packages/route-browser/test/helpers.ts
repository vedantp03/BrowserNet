import { CheckoutHalt, createCredentialHandle, formatMoney, Secret } from "@browsernet/contracts";
import type { Buyer, CardDetails, ExecuteHooks, Failure, Merchant, ObservedCheckout, Order, Quote, RouteContext, RouteState } from "@browsernet/contracts";
import type { BrowserTiming } from "../src/index.ts";

export const CARD_NUMBER = "4000009990001984";
export const CARD_CVC = "7391";

/** Four digits standing alone, so that a port or a timestamp cannot match by accident. */
export const holdsCard = (text: string): boolean => text.includes(CARD_NUMBER) || new RegExp(`(?<!\\d)${CARD_CVC}(?!\\d)`).test(text);

export const BUYER: Buyer = {
  email: "ada@example.com",
  firstName: "Ada",
  lastName: "Lovelace",
  phone: "+1 415 555 0100",
  address: { line1: "12 Analytical Way", line2: "Unit 3", city: "Oakland", region: "CA", postalCode: "94607", country: "US" },
};

/** Short enough for tests, and long enough for a busy machine. */
export const TEST_TIMING: Partial<BrowserTiming> = { stepMs: 8_000, quietMs: 300, settleMs: 4_000, outcomeMs: 10_000, processingMs: 300, pollMs: 25 };

export interface TestContext extends RouteContext {
  notes: { type: string; data?: Record<string, unknown> }[];
}

export function contextFor(merchant: Merchant, sku: string, options: { quantity?: number; signal?: AbortSignal; order?: Order } = {}): TestContext {
  const notes: TestContext["notes"] = [];
  return {
    purchaseId: `test-${sku}`,
    merchant,
    request: { merchantId: merchant.id, sku, quantity: options.quantity ?? 1, maxTotal: 1_000_000, reason: "test" },
    buyer: BUYER,
    order: options.order ?? null,
    orderedAt: null,
    payableSince: null,
    signal: options.signal ?? new AbortController().signal,
    note: (type, data) => void notes.push(data ? { type, data } : { type }),
    notes,
  };
}

export function testCard(): CardDetails {
  return { number: new Secret(CARD_NUMBER), cvc: new Secret(CARD_CVC), expMonth: 7, expYear: 2031, name: "Ada Lovelace", postalCode: "94607" };
}

export interface RecordingHooks extends ExecuteHooks {
  authorized: ObservedCheckout[];
  committed: { observed: ObservedCheckout; routeState: RouteState }[];
}

/** Stands in for core: compares what the page shows with the approved quote, as the safety rules say. */
export function hooksFor(merchant: Merchant, quote: Quote, extra: { beforeCommitResolves?: () => Promise<void> } = {}): RecordingHooks {
  const check = (observed: ObservedCheckout): void => {
    const halt = (code: Failure["code"], message: string, details: Partial<Failure> = {}): never => {
      throw new CheckoutHalt({ code, message, ...details });
    };
    if (observed.merchantOrigin !== merchant.origin) halt("MERCHANT_NOT_ALLOWED", "Wrong merchant");
    if (!merchant.paymentOrigins.includes(observed.paymentOrigin)) halt("PAYMENT_ORIGIN_NOT_ALLOWED", "Wrong payment origin", { observed: observed.paymentOrigin });
    const items = (lines: Quote["lines"]) => JSON.stringify(lines.map(({ sku, quantity }) => [sku, quantity]));
    if (items(observed.lines) !== items(quote.lines)) halt("ITEM_MISMATCH", "Different items");
    if (JSON.stringify(observed.totals) !== JSON.stringify(quote.totals) || observed.currency !== quote.currency) {
      halt("TOTAL_MISMATCH", "Different total", { expected: formatMoney(quote.totals.total, quote.currency), observed: formatMoney(observed.totals.total, observed.currency) });
    }
  };
  const hooks: RecordingHooks = {
    authorized: [],
    committed: [],
    async authorizePayment(observed) {
      hooks.authorized.push(observed);
      check(observed);
      return createCredentialHandle({ brand: "visa", last4: CARD_NUMBER.slice(-4) }, async () => testCard());
    },
    async commitSubmit(observed, routeState) {
      check(observed);
      hooks.committed.push({ observed, routeState });
      await extra.beforeCommitResolves?.();
    },
    async confirmHandoff() {
      throw new Error("BrowserNet pays at this merchant");
    },
  };
  return hooks;
}
