import type { Merchant, SpendRequest } from "@browsernet/contracts";

export const merchant: Merchant = {
  id: "sandbox",
  name: "Sandbox Store",
  origin: "http://localhost:4300",
  paymentOrigins: ["http://localhost:4301"],
  routes: ["ucp"],
  currency: "USD",
  mode: "test",
  payer: "browsernet",
};

export function spendRequest(overrides: Partial<SpendRequest> = {}): SpendRequest {
  return {
    idempotencyKey: "approval-1",
    merchant,
    lines: [{ sku: "BN-OK", title: "Ceramic pour-over set", quantity: 1, unitPrice: 4200 }],
    totals: { subtotal: 4200, shipping: 500, tax: 336, discount: 0, total: 5036 },
    currency: "USD",
    context: "Buying one ceramic pour-over set from Sandbox Store for its owner, who approved this exact merchant, item and total in BrowserNet.",
    ...overrides,
  };
}

export const otherTotals = { subtotal: 4200, shipping: 1400, tax: 336, discount: 0, total: 5936 };
