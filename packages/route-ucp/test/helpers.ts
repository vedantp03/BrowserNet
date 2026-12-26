import {
  CheckoutHalt,
  createCredentialHandle,
  Secret,
  type Buyer,
  type CredentialHandle,
  type ExecuteHooks,
  type Merchant,
  type ObservedCheckout,
  type Quote,
  type RouteContext,
  type RouteState,
} from "@browsernet/contracts";
import { createUcpRoute, type UcpRouteOptions } from "../src/index.ts";
import { CARD_NUMBER } from "./fake-merchant.ts";

export const CVC = "739";

export const buyer: Buyer = {
  email: "ada@example.com",
  firstName: "Ada",
  lastName: "Lovelace",
  phone: "(555) 555-0100",
  address: { line1: "1 Main St", line2: "Apt 2", city: "Springfield", region: "IL", postalCode: "62701", country: "US" },
};

/** Polls fast, but leaves enough time to recover on a busy machine. */
export const createFastRoute = (options: UcpRouteOptions = {}) =>
  createUcpRoute({ ...options, timing: { pollInitialMs: 5, pollMaxMs: 20, recoverForMs: 10_000, requestTimeoutMs: 10_000, completeTimeoutMs: 10_000, ...options.timing } });

export interface TestContext extends RouteContext {
  notes: { type: string; data: Record<string, unknown> | undefined }[];
}

export function createContext(merchant: Merchant, overrides: Partial<RouteContext> = {}): TestContext {
  const notes: TestContext["notes"] = [];
  return {
    purchaseId: "pur_1",
    merchant,
    request: { merchantId: merchant.id, sku: "SKU-1", quantity: 1, maxTotal: 10_000, reason: "A gift" },
    buyer,
    order: null,
    orderedAt: null,
    payableSince: null,
    signal: new AbortController().signal,
    note: (type, data) => notes.push({ type, data }),
    ...overrides,
    notes,
  };
}

export function createCard(): { handle: CredentialHandle; revealed: () => number } {
  let revealed = 0;
  const handle = createCredentialHandle({ brand: "visa", last4: "1984" }, async () => {
    revealed += 1;
    return { number: new Secret(CARD_NUMBER), cvc: new Secret(CVC), expMonth: 12, expYear: 2030, name: "Ada Lovelace", postalCode: "62701" };
  });
  return { handle, revealed: () => revealed };
}

export interface TestHooks extends ExecuteHooks {
  authorized: ObservedCheckout[];
  committed: { observed: ObservedCheckout; routeState: RouteState }[];
  revealed: () => number;
}

/** The same comparison that core makes, reduced to what the adapter tests need. */
export function createHooks(quote: Quote, merchant: Merchant, overrides: Partial<ExecuteHooks> = {}): TestHooks {
  const card = createCard();
  const authorized: TestHooks["authorized"] = [];
  const committed: TestHooks["committed"] = [];
  const check = (observed: ObservedCheckout) => {
    const items = (lines: ObservedCheckout["lines"]) => JSON.stringify(lines.map(({ sku, quantity }) => [sku, quantity]));
    if (items(observed.lines) !== items(quote.lines)) throw new CheckoutHalt({ code: "ITEM_MISMATCH", message: "Different items" });
    if (observed.totals.total !== quote.totals.total || observed.currency !== quote.currency) {
      throw new CheckoutHalt({ code: "TOTAL_MISMATCH", message: "Different total" });
    }
    if (observed.merchantOrigin !== quote.merchantOrigin) throw new CheckoutHalt({ code: "MERCHANT_NOT_ALLOWED", message: "Different merchant" });
    if (![merchant.origin, ...merchant.paymentOrigins].includes(observed.paymentOrigin)) {
      throw new CheckoutHalt({ code: "PAYMENT_ORIGIN_NOT_ALLOWED", message: "Different payment origin" });
    }
  };
  return {
    authorized,
    committed,
    revealed: card.revealed,
    async authorizePayment(observed) {
      authorized.push(observed);
      if (overrides.authorizePayment) return overrides.authorizePayment(observed);
      check(observed);
      return card.handle;
    },
    async commitSubmit(observed, routeState) {
      // Core stores JSON, so tests only ever hand back what survives that.
      committed.push({ observed, routeState: JSON.parse(JSON.stringify(routeState)) as RouteState });
      if (overrides.commitSubmit) return overrides.commitSubmit(observed, routeState);
      check(observed);
    },
    async confirmHandoff() {
      throw new Error("BrowserNet pays at this merchant");
    },
  };
}

/** What Node's fetch throws when no address of the host accepted a connection in time. Nothing was sent. */
export function neverConnected(): TypeError {
  const attempt = (code: string) => Object.assign(new Error(code), { code, syscall: "connect" });
  const cause = Object.assign(new AggregateError([attempt("ETIMEDOUT"), attempt("ECONNREFUSED")]), { code: "ETIMEDOUT" });
  return new TypeError("fetch failed", { cause });
}

/** Fails the first requests to a path with this error instead of sending them, and counts every try. */
export function failingFetch(path: RegExp, failures: number, error: () => Error = neverConnected): { fetch: typeof fetch; tries: () => number } {
  let tries = 0;
  return {
    tries: () => tries,
    fetch: async (input, init) => {
      if (path.test(new URL(String(input)).pathname)) {
        tries += 1;
        if (tries <= failures) throw error();
      }
      return fetch(input, init);
    },
  };
}
