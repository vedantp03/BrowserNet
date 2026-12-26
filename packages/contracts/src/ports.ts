import type {
  AuditEvent,
  Buyer,
  Caution,
  Line,
  Listing,
  Merchant,
  Metrics,
  Order,
  OrderCandidate,
  Purchase,
  PurchaseRequest,
  Quote,
  Receipt,
  Review,
  StoreRecord,
  RouteKind,
  Totals,
} from "./entities.ts";
import type { Failure, Handoff } from "./failures.ts";
import type { CredentialHandle } from "./secret.ts";
import type { PurchaseState } from "./states.ts";

/** Sent on every request BrowserNet makes to a merchant. Agents are always disclosed. */
export const BROWSERNET_USER_AGENT = "BrowserNet/0.1 (shopping agent; +https://github.com/browsernet)";

/** JSON a route persists so that a different process can find the same checkout again. Never card data. */
export type RouteState = Record<string, unknown>;

export interface RouteContext {
  purchaseId: string;
  merchant: Merchant;
  request: PurchaseRequest;
  buyer: Buyer;
  /** The order that is already on record, so that `inspect` can ask about it after the checkout itself is gone. */
  order: Order | null;
  /** When that order was first seen, so it was placed before. Null without an order. */
  orderedAt: string | null;
  /**
   * The owner may have paid since this moment, so `inspect` may offer orders that were placed after it. Null
   * when no such offer is wanted, in which case the owner's order history should not be searched for one.
   */
  payableSince: string | null;
  /** Aborts on shutdown or when the time budget for this step runs out. */
  signal: AbortSignal;
  /** Adds a step to the audit log. `data` must not hold card details or raw HTML. */
  note(type: string, data?: Record<string, unknown>): void;
}

export type QuoteResult =
  | {
      kind: "quoted";
      quote: Quote;
      routeState: RouteState;
      /** The store's own name, when the merchant was only known by its domain. */
      merchantName?: string;
      review?: Review;
      cautions?: Caution[];
      store?: StoreRecord;
    }
  /** The store's name and what it says about the item are given when they were found out before the failure. */
  | { kind: "failed"; failure: Failure; merchantName?: string; listing?: Listing }
  /** This route cannot serve the merchant at all. Core tries the merchant's next route. */
  | { kind: "unsupported"; detail: string };

/** What the live checkout shows at this instant, read from the merchant and never copied from the quote. */
export interface ObservedCheckout {
  merchantOrigin: string;
  /** The origin that will receive the card. */
  paymentOrigin: string;
  lines: Line[];
  totals: Totals;
  currency: string;
}

export interface ExecuteHooks {
  /**
   * Policy check, then the card. Call it immediately before payment entry. A route that quotes a review also
   * passes `terms`, as for `confirmHandoff`. Throws CheckoutHalt.
   */
  authorizePayment(observed: ObservedCheckout, terms?: { review: Review | null; cautions: Caution[] }): Promise<CredentialHandle>;
  /**
   * Policy check again, then a durable `submitted` record. Resolve this BEFORE the irreversible
   * click or request, re-reading the page first so late price changes are caught. Throws CheckoutHalt.
   * After it resolves, submit at most once.
   */
  commitSubmit(observed: ObservedCheckout, routeState: RouteState): Promise<void>;
  /**
   * For merchants with `payer: "owner"`, in place of the two above: the same policy check, right before
   * the checkout is handed to the owner with an OWNER_PAYMENT handoff. `terms` is what the checkout says now
   * about everything but the money, made in the same way as for the quote. Throws CheckoutHalt.
   */
  confirmHandoff(observed: ObservedCheckout, terms: { review: Review | null; cautions: Caution[] }): Promise<void>;
}

export type ExecuteResult =
  | { kind: "confirmed"; order: Order }
  /** Submitted, and the answer was lost or unclear. Core reconciles with `inspect`. */
  | { kind: "uncertain"; detail: string }
  /** Before submit: nothing was sent. After submit: the merchant conclusively said no order exists. */
  | { kind: "failed"; failure: Failure }
  | { kind: "handoff"; handoff: Handoff };

/**
 * `candidates` are orders that could belong to this purchase, for merchants that the owner pays. Leave them
 * out when the order history was not searched this time. Core decides what they are worth, because only core
 * knows which of them belong to other purchases.
 */
export type InspectResult =
  /** The merchant itself says that this order came from this checkout, or it is the order that is on record. */
  | {
      kind: "order";
      order: Order;
      /** Set when the order on record was only found again by comparing, so that core can rule out that it is another purchase's. */
      isGuess?: boolean;
    }
  | { kind: "none"; conclusive: boolean; failure?: Failure; detail: string; candidates?: OrderCandidate[] }
  | { kind: "handoff"; handoff: Handoff }
  /**
   * The owner can no longer pay at this checkout, and it names no order. `unpaid` is true only when nothing
   * points to a payment: the order history could be read, and nothing was bought from this merchant.
   */
  | { kind: "closed"; detail: string; unpaid: boolean; candidates?: OrderCandidate[] };

export interface RouteAdapter {
  readonly route: RouteKind;
  /** The least time between two regular looks at one purchase, before and after there is an order. For services that limit polling. */
  readonly inspectEvery?: { checkoutMs: number; orderMs: number };
  /** Reaches a payable checkout and reads its final total. Never enters payment details. */
  quote(ctx: RouteContext): Promise<QuoteResult>;
  execute(ctx: RouteContext, quote: Quote, routeState: RouteState, hooks: ExecuteHooks): Promise<ExecuteResult>;
  /** Read-only from the buyer's point of view: it must never cause a new order. */
  inspect(ctx: RouteContext, routeState: RouteState): Promise<InspectResult>;
  close?(): Promise<void>;
}

export type SpendStatus = "pending" | "approved" | "denied" | "expired" | "failed" | "cancelled";

export interface Spend {
  id: string;
  status: SpendStatus;
  approvalUrl: string | null;
  amount: number;
  /** The most the merchant can charge. Equal to `amount` unless the wallet adds a buffer it cannot turn off. */
  maxCharge: number;
  currency: string;
  expiresAt: string | null;
}

export interface SpendRequest {
  /** The approval ID. The same key must always return the same spend. */
  idempotencyKey: string;
  merchant: Merchant;
  lines: Line[];
  totals: Totals;
  currency: string;
  /** Plain description for the owner's wallet, at least 100 characters. */
  context: string;
}

/** Issues a card limited to one merchant and one exact amount. */
export interface WalletAdapter {
  /** "none" is for a BrowserNet whose merchants are all paid by the owner. It refuses every request. */
  readonly kind: "sandbox" | "link-test" | "none";
  requestSpend(request: SpendRequest): Promise<Spend>;
  getSpend(id: string): Promise<Spend>;
  /** Only valid for an approved spend. The card stays inside the returned handle. */
  credential(id: string): Promise<CredentialHandle>;
  cancel(id: string): Promise<void>;
}

export interface Actor {
  kind: "agent" | "owner";
  id: string;
}

export const SERVICE_ERROR_CODES = [
  "NOT_FOUND",
  "FORBIDDEN",
  "INVALID_REQUEST",
  "IDEMPOTENCY_CONFLICT",
  /** The quote the owner looked at is not the current one. */
  "QUOTE_CHANGED",
  /** The purchase is in a state that does not allow this. */
  "WRONG_STATE",
  /** This agent already has as many purchases waiting as the owner's policy allows. */
  "TOO_MANY_WAITING",
  /** This agent has made as many requests in the last hour as the owner's policy allows. */
  "TOO_MANY_REQUESTS",
] as const;
export type ServiceErrorCode = (typeof SERVICE_ERROR_CODES)[number];

export class ServiceError extends Error {
  readonly code: ServiceErrorCode;

  constructor(code: ServiceErrorCode, message: string) {
    super(message);
    this.name = "ServiceError";
    this.code = code;
  }
}

/**
 * The application boundary the HTTP API and MCP server sit on. Agents see only their own purchases
 * (anything else is NOT_FOUND) and can never approve. Methods return quickly; work runs behind them.
 */
export interface PurchaseService {
  start(): Promise<void>;
  stop(): Promise<void>;
  merchants(): Merchant[];
  requestPurchase(actor: Actor, request: PurchaseRequest, idempotencyKey: string): Promise<Purchase>;
  getPurchase(actor: Actor, id: string): Promise<Purchase>;
  listPurchases(actor: Actor, filter?: { states?: PurchaseState[]; limit?: number }): Promise<Purchase[]>;
  /**
   * Looks again whether a purchase that is `on_hold` can go on. The owner says that they have seen to what it
   * waits for. It goes on without this when their account becomes connected. Changes nothing in any other state. Owner only.
   */
  retry(actor: Actor, id: string): Promise<Purchase>;
  approve(actor: Actor, id: string, quoteHash: string): Promise<Purchase>;
  decline(actor: Actor, id: string): Promise<Purchase>;
  /**
   * Only while `isCancellable(state)`. The owner can also call off a purchase that waits for their own payment.
   * The merchant is asked once more before that, and an order that turns up then is recorded instead.
   */
  cancel(actor: Actor, id: string): Promise<Purchase>;
  receipt(actor: Actor, id: string): Promise<Receipt>;
  audit(actor: Actor, id: string): Promise<{ events: AuditEvent[]; intact: boolean }>;
  metrics(actor: Actor): Promise<Metrics>;
  /** The owner says that one of the purchase's `candidates` is its order. Owner only. */
  claimOrder(actor: Actor, id: string, orderId: string): Promise<Purchase>;
  /** Asks the merchant about this purchase again soon instead of at the next regular look. Owner only. */
  checkNow(actor: Actor, id: string): Promise<Purchase>;
  /** Resolves when the purchase leaves `whileIn`, or with its current state after `timeoutMs`. */
  waitForChange(actor: Actor, id: string, whileIn: PurchaseState[], timeoutMs: number): Promise<Purchase>;
  /**
   * Calls `listener` with a purchase's ID after each change that this process makes to it. Owner only. Changes
   * from before the call or from another process are not reported. Returns how to stop it.
   */
  onChange(actor: Actor, listener: (id: string) => void): () => void;
}
