import type {
  AuditEvent,
  Buyer,
  Line,
  Merchant,
  Metrics,
  Order,
  Purchase,
  PurchaseRequest,
  Quote,
  Receipt,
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
  /** Aborts on shutdown or when the time budget for this step runs out. */
  signal: AbortSignal;
  /** Adds a step to the audit log. `data` must not hold card details or raw HTML. */
  note(type: string, data?: Record<string, unknown>): void;
}

export type QuoteResult =
  | { kind: "quoted"; quote: Quote; routeState: RouteState }
  | { kind: "failed"; failure: Failure }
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
  /** Policy check, then the card. Call it immediately before payment entry. Throws CheckoutHalt. */
  authorizePayment(observed: ObservedCheckout): Promise<CredentialHandle>;
  /**
   * Policy check again, then a durable `submitted` record. Resolve this BEFORE the irreversible
   * click or request, re-reading the page first so late price changes are caught. Throws CheckoutHalt.
   * After it resolves, submit at most once.
   */
  commitSubmit(observed: ObservedCheckout, routeState: RouteState): Promise<void>;
}

export type ExecuteResult =
  | { kind: "confirmed"; order: Order }
  /** Submitted, and the answer was lost or unclear. Core reconciles with `inspect`. */
  | { kind: "uncertain"; detail: string }
  /** Before submit: nothing was sent. After submit: the merchant conclusively said no order exists. */
  | { kind: "failed"; failure: Failure }
  | { kind: "handoff"; handoff: Handoff };

export type InspectResult =
  | { kind: "order"; order: Order }
  | { kind: "none"; conclusive: boolean; failure?: Failure; detail: string }
  | { kind: "handoff"; handoff: Handoff };

export interface RouteAdapter {
  readonly route: RouteKind;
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
  readonly kind: "sandbox" | "link-test";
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
  approve(actor: Actor, id: string, quoteHash: string): Promise<Purchase>;
  decline(actor: Actor, id: string): Promise<Purchase>;
  /** Only while `isCancellable(state)`. */
  cancel(actor: Actor, id: string): Promise<Purchase>;
  receipt(actor: Actor, id: string): Promise<Receipt>;
  audit(actor: Actor, id: string): Promise<{ events: AuditEvent[]; intact: boolean }>;
  metrics(actor: Actor): Promise<Metrics>;
  /** Resolves when the purchase leaves `whileIn`, or with its current state after `timeoutMs`. */
  waitForChange(actor: Actor, id: string, whileIn: PurchaseState[], timeoutMs: number): Promise<Purchase>;
}
