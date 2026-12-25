import {
  type Actor,
  type AuditEvent,
  type Merchant,
  type Metrics,
  type Purchase,
  type PurchaseRequest,
  type PurchaseService,
  type PurchaseState,
  type Quote,
  quoteHash,
  type Receipt,
} from "@browsernet/contracts";

const AT = "2026-12-21T12:00:00.000Z";

export const REQUEST: PurchaseRequest = { merchantId: "sandbox-store", sku: "BN-OK", quantity: 1, maxTotal: 6000, reason: "The owner asked for it" };

export const QUOTE: Quote = {
  merchantId: "sandbox-store",
  merchantOrigin: "http://localhost:4300",
  route: "ucp",
  lines: [{ sku: "BN-OK", title: "Ceramic pour-over set", quantity: 1, unitPrice: 4200 }],
  totals: { subtotal: 4200, shipping: 500, tax: 336, discount: 0, total: 5036 },
  currency: "USD",
  quotedAt: AT,
  expiresAt: "2026-12-21T12:15:00.000Z",
};

export const QUOTE_HASH = quoteHash(QUOTE);

export const PURCHASE: Purchase = {
  id: "pur_1",
  agentId: "agent-a",
  ownerId: "owner",
  state: "awaiting_approval",
  request: REQUEST,
  merchantName: "Sandbox Store",
  hold: null,
  listing: null,
  store: null,
  quote: QUOTE,
  payer: "browsernet",
  quoteHash: QUOTE_HASH,
  approval: null,
  walletApprovalUrl: null,
  walletMaxCharge: null,
  orderCheckedAt: null,
  candidates: [],
  payableSince: null,
  payableUntil: null,
  cautions: [],
  review: null,
  card: null,
  order: null,
  failure: null,
  handoff: null,
  createdAt: AT,
  updatedAt: AT,
  submittedAt: null,
  settledAt: null,
};

export const RECEIPT: Receipt = {
  purchaseId: "pur_1",
  merchantId: "sandbox-store",
  merchantName: "Sandbox Store",
  order: { id: "ord_1", permalinkUrl: "http://localhost:4300/orders/ord_1", status: "placed", total: 5036, currency: "USD", refunded: 0 },
  lines: QUOTE.lines,
  totals: QUOTE.totals,
  currency: "USD",
  card: { brand: "visa", last4: "1984" },
  isPlayMoney: false,
  approvedBy: "owner",
  approvedAt: AT,
  confirmedAt: AT,
  auditHead: "a".repeat(64),
};

const AUDIT_EVENT: AuditEvent = { purchaseId: "pur_1", seq: 1, at: AT, actor: "agent", type: "state.draft", data: {}, prevHash: "", hash: "b".repeat(64) };

const METRICS: Metrics = {
  purchases: 1,
  byState: { awaiting_approval: 1 },
  byFailure: {},
  submitted: 0,
  confirmedCompletionRate: null,
  cancelRate: null,
  unknownOutcomeRate: null,
  medianApprovalToConfirmedMs: null,
};

/** Fields a careless service could attach. None of them may appear in an API response. */
export const INTERNAL = { routeState: { sessionId: "internal-session" }, version: 7, secretNote: "internal-note" };

const MERCHANT: Merchant = {
  id: "sandbox-store",
  name: "Sandbox Store",
  origin: "http://localhost:4300",
  paymentOrigins: ["http://localhost:4301"],
  routes: ["ucp", "browser"],
  browserProfile: "sandbox-store",
  currency: "USD",
  mode: "test",
  payer: "browsernet",
};

export interface Call {
  method: keyof PurchaseService;
  args: unknown[];
}

export interface FakeService extends PurchaseService {
  readonly calls: Call[];
  /** Replaces the state and wakes everyone who waits. */
  setState(state: PurchaseState): void;
  /** Makes every later call fail with this. */
  failWith(error: unknown): void;
}

export function createFakeService(): FakeService {
  const calls: Call[] = [];
  const wakers = new Set<() => void>();
  let state: PurchaseState = PURCHASE.state;
  let failing: { error: unknown } | undefined;

  function record(method: Call["method"], ...args: unknown[]): void {
    calls.push({ method, args });
    if (failing) throw failing.error;
  }
  const current = (): Purchase => ({ ...PURCHASE, ...INTERNAL, state });

  return {
    calls,
    setState(next) {
      state = next;
      for (const wake of wakers) wake();
    },
    failWith(error) {
      failing = { error };
    },
    async start() {},
    async stop() {},
    merchants() {
      record("merchants");
      return [{ ...MERCHANT, ...INTERNAL }];
    },
    async requestPurchase(actor: Actor, request, key) {
      record("requestPurchase", actor, request, key);
      return current();
    },
    async getPurchase(actor, id) {
      record("getPurchase", actor, id);
      return current();
    },
    async listPurchases(actor, filter) {
      record("listPurchases", actor, filter);
      return [current()];
    },
    async approve(actor, id, hash) {
      record("approve", actor, id, hash);
      return current();
    },
    async decline(actor, id) {
      record("decline", actor, id);
      return current();
    },
    async cancel(actor, id) {
      record("cancel", actor, id);
      return current();
    },
    async retry(actor, id) {
      record("retry", actor, id);
      return current();
    },
    async claimOrder(actor, id, orderId) {
      record("claimOrder", actor, id, orderId);
      return current();
    },
    async checkNow(actor, id) {
      record("checkNow", actor, id);
      return current();
    },
    async receipt(actor, id) {
      record("receipt", actor, id);
      return { ...RECEIPT, ...INTERNAL };
    },
    async audit(actor, id) {
      record("audit", actor, id);
      return { events: [{ ...AUDIT_EVENT, ...INTERNAL }], intact: true, ...INTERNAL };
    },
    async metrics(actor) {
      record("metrics", actor);
      return { ...METRICS, ...INTERNAL };
    },
    onChange(actor) {
      record("onChange", actor);
      return () => undefined;
    },
    async waitForChange(actor, id, whileIn, timeoutMs) {
      record("waitForChange", actor, id, whileIn, timeoutMs);
      if (!whileIn.includes(state)) return current();
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          wakers.delete(done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        wakers.add(done);
      });
      return current();
    },
  };
}
