import { type AccountInfo, type AgentConnection, type Caution, formatMoney, isPlayMoney, isSettled, type PhoneSignIn, PURCHASE_STATES, type Purchase, type PurchaseState, sha256Canonical, type StoreAccountStatus, type TextConversation, type TextHelpers } from "@browsernet/contracts";
import type { Audit } from "./api.ts";
import { FAILURE_COPY, HANDOFF_COPY, STATE_COPY, stateSentence } from "./copy.ts";
import type { Times } from "./format.ts";
import { plainText } from "./text.ts";

/** A handed-off purchase is still open for the owner, although BrowserNet has stopped working on it. */
const isOpen = (state: PurchaseState) => !isSettled(state) || state === "handed_off";
export const OPEN_STATES: readonly PurchaseState[] = PURCHASE_STATES.filter(isOpen);
export const FINISHED_STATES: readonly PurchaseState[] = PURCHASE_STATES.filter((state) => !isOpen(state));

export interface Groups {
  waiting: Purchase[];
  /** Approved, checked, and ready for the owner to pay at the store. */
  toPay: Purchase[];
  active: Purchase[];
}

/** An order that only BrowserNet knows about. */
export const isPlayed = (purchase: Purchase) => purchase.state === "confirmed" && isPlayMoney(purchase);

export const isToPay = ({ state, handoff }: Purchase) => state === "handed_off" && handoff?.reason === "OWNER_PAYMENT";
const needsOwner = (purchase: Purchase) => purchase.state === "handed_off" || purchase.state === "on_hold" || purchase.walletApprovalUrl !== null;

export function groupOpen(purchases: readonly Purchase[]): Groups {
  const byExpiry = (p: Purchase) => p.quote?.expiresAt ?? p.createdAt;
  return {
    // Soonest to expire first. New arrivals then join at the end instead of pushing others down.
    waiting: purchases.filter((p) => p.state === "awaiting_approval").sort((a, b) => byExpiry(a).localeCompare(byExpiry(b))),
    toPay: purchases.filter(isToPay).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    active: purchases
      .filter((p) => p.state !== "awaiting_approval" && isOpen(p.state) && !isToPay(p))
      .sort((a, b) => Number(needsOwner(b)) - Number(needsOwner(a)) || b.updatedAt.localeCompare(a.updatedAt)),
  };
}

const CANCELLED_IS_NEWS_FOR_MS = 7 * 24 * 60 * 60_000;

/** Orders that the owner may still believe are coming. They are listed on their own, ahead of the history. */
export function splitCancelled(finished: readonly Purchase[], now: number): { cancelled: Purchase[]; rest: Purchase[] } {
  const isNews = (purchase: Purchase) => purchase.state === "cancelled" && now - Date.parse(purchase.updatedAt) < CANCELLED_IS_NEWS_FOR_MS;
  return { cancelled: finished.filter(isNews), rest: finished.filter((purchase) => !isNews(purchase)) };
}

/** A purchase that the owner is about to pay counts too: the page should notice the order while they come back to it. */
export function inProgress(purchases: readonly Purchase[]): boolean {
  return purchases.some((purchase) => !isSettled(purchase.state) || isToPay(purchase));
}

/** What the agent asked for, before there is a quote. A catalog's long ID tells a person nothing. */
export function requestedItem({ listing, request: { quantity, sku } }: Pick<Purchase, "listing" | "request">): string {
  if (listing !== null) return `${quantity} × ${plainText(listing.title, 120)}`;
  return `${quantity} × ${sku.startsWith("gid://") ? (quantity === 1 ? "item" : "items") : sku}`;
}

export function itemSummary(purchase: Purchase): string {
  const [first, ...rest] = purchase.quote?.lines ?? [];
  if (!first) return requestedItem(purchase);
  const more = rest.length > 0 ? ` and ${rest.length} more` : "";
  return `${first.quantity} × ${plainText(first.title, 120)}${more}`;
}

/** What the merchant charged if there is an order, else what was quoted. Null before there is a price. */
export function amountOf(purchase: Purchase): string | null {
  if (purchase.order) return formatMoney(purchase.order.total, purchase.order.currency);
  return purchase.quote ? formatMoney(purchase.quote.totals.total, purchase.quote.currency) : null;
}

export function headline(purchase: Purchase): string {
  const merchant = plainText(purchase.merchantName, 120);
  const amount = amountOf(purchase);
  const withAmount = amount === null ? "" : ` ${amount}`;
  switch (purchase.state) {
    case "draft":
    case "quoted":
      return `Getting a price from ${merchant}`;
    case "on_hold":
      return "Waiting for your Shop account";
    case "awaiting_approval":
      return purchase.payer === "owner" || isPlayMoney(purchase) ? `Buy this from ${merchant}${amount === null ? "" : ` for ${amount}`}?` : `Pay ${merchant}${withAmount}?`;
    case "approved":
    case "paying":
      if (purchase.payer === "owner" || isPlayMoney(purchase)) return `Checking the checkout at ${merchant}`;
      return `Paying ${merchant}${withAmount}`;
    case "submitted":
      return `Paying ${merchant}${withAmount}`;
    case "confirmed":
      if (isPlayed(purchase)) return `Bought with play money${amount === null ? "" : ` for ${amount}`}`;
      return amount === null ? "Order placed" : `Order placed for ${amount}`;
    case "cancelled":
      return `${merchant} cancelled your order`;
    case "abandoned":
      return purchase.submittedAt === null && purchase.payableSince === null ? "Nothing was bought" : "This purchase was closed";
    case "handed_off":
      return purchase.handoff ? HANDOFF_COPY[purchase.handoff.reason].title : STATE_COPY.handed_off.sentence;
    case "failed":
      return purchase.failure ? FAILURE_COPY[purchase.failure.code].title : STATE_COPY.failed.sentence;
  }
}

/** The sentence under the headline. */
export function explanation(purchase: Purchase): string {
  const { state, failure, handoff, candidates } = purchase;
  if (state === "failed" && failure) return FAILURE_COPY[failure.code].sentence;
  if (isPlayed(purchase)) return "BrowserNet checked the store’s live checkout once more and stopped before the payment. The store has no order, so nothing is coming.";
  if (state === "handed_off" && handoff?.reason === "CHECKOUT_OVER") {
    if (candidates.length === 0) return HANDOFF_COPY.CHECKOUT_OVER.sentence;
    return `The store's payment page is gone. BrowserNet found ${candidates.length === 1 ? "an order" : "orders"} that could be this purchase, and only you can tell.`;
  }
  return isToPay(purchase) ? HANDOFF_COPY.OWNER_PAYMENT.sentence : stateSentence(purchase);
}

export interface CautionCopy {
  text: string;
  /** The earlier purchase it is about. */
  purchaseId: string | null;
}

export function cautionCopy(caution: Caution, merchantName: string, dayTime: Times["dayTime"], isPlay = false): CautionCopy {
  if (caution.code === "MERCHANT_ASKS_MORE") {
    return { text: `${plainText(merchantName, 120)} may ask you something on the payment page, such as a delivery date. The total there can still change, so look at it again.`, purchaseId: null };
  }
  if (caution.code === "MERCHANT_CANCELS_ORDERS") {
    const orders = caution.orders === 1 ? "the only order" : `${caution.cancelled} of the last ${caution.orders} orders`;
    return { text: `${plainText(merchantName, 120)} cancelled ${orders} that BrowserNet placed there, after confirming ${caution.cancelled === 1 ? "it" : "them"}.`, purchaseId: null };
  }
  if (caution.code === "PLAY_MONEY") return { text: "This is play money. The store, the item and the price are real, but nothing is really bought when you approve.", purchaseId: null };
  if (caution.code === "SECONDHAND") return { text: `${plainText(merchantName, 120)} sells this item as used.`, purchaseId: null };
  const when = dayTime(caution.at);
  switch (caution.state) {
    case "confirmed":
      if (isPlay) return { text: `You already tried this item with play money. That purchase was requested on ${when}.`, purchaseId: caution.purchaseId };
      return { text: `You already bought this item here. That purchase was requested on ${when}.`, purchaseId: caution.purchaseId };
    case "handed_off":
    case "submitted":
      return { text: `You may already have paid for this item here. That purchase was requested on ${when}, and its outcome was not settled.`, purchaseId: caution.purchaseId };
    default:
      return { text: `Another purchase of this item here was already under way. It was requested on ${when}.`, purchaseId: caution.purchaseId };
  }
}

/** Asked before a purchase that may already be paid is called off. */
export const CALL_OFF_QUESTION = "Call this purchase off? BrowserNet asks the store once more first. If you have already paid, this does not cancel the order.";

/** The one thing every stopped purchase has to answer: did a payment go out? */
export function paymentFact(purchase: Purchase): string {
  if (purchase.payer === "owner" && purchase.state !== "confirmed" && purchase.state !== "cancelled") {
    if (purchase.payableSince === null) return "Nothing was paid.";
    if (isToPay(purchase)) return "BrowserNet has not seen an order yet. Only you can pay, on the store's page.";
    return "BrowserNet did not pay, and it found no order. If you did pay at the store, ask them about it.";
  }
  if (purchase.submittedAt === null) return "No payment was submitted.";
  switch (purchase.state) {
    case "failed":
      return "A payment was submitted once, and the merchant confirmed that there is no order.";
    case "handed_off":
      return purchase.handoff?.reason === "OUTCOME_UNKNOWN"
        ? "A payment was submitted once. Nobody has confirmed whether it went through."
        : "A payment was submitted once, and it is not complete.";
    case "abandoned":
      return "A payment was submitted once before this was closed. Check with the merchant.";
    default:
      return "A payment was submitted once.";
  }
}

/** Changes whenever anything on the page would. Lets the browser ask "anything new?" without the data. */
export function versionOf(value: Purchase[] | { purchase: Purchase; audit: Audit | null }): string {
  // Lists do not show when an order was last looked at, which happens far more often than it changes.
  const shown = Array.isArray(value) ? value.map((purchase) => ({ ...purchase, orderCheckedAt: null })) : value;
  return sha256Canonical(shown).slice(0, 32);
}

/** The account counts too, because the page asks for it while it is not connected. */
export const textsVersion = (conversation: TextConversation, account: StoreAccountStatus | null, helpers: TextHelpers): string => sha256Canonical({ conversation, account: account?.state ?? null, helpers }).slice(0, 32);

/** The list of all purchases, with what stands above it. When an agent was last used is not shown there. */
/** Whether the agent that is to answer the texts still has to be made wakeable, without which it never does. */
export const needsWaking = ({ chosen, available }: TextHelpers): boolean => available.some(({ id, app, isListening, canBeWoken }) => id === chosen && app !== null && !isListening && !canBeWoken);

export function listVersion(purchases: Purchase[], account: StoreAccountStatus | null, agents: AgentConnection[], needsWaking: boolean): string {
  return sha256Canonical({ needsWaking, purchases: versionOf(purchases), account: account && { state: account.state, signIn: account.signIn }, agents: agents.map(({ id, name, disconnectedAt }) => ({ id, name, isConnected: disconnectedAt === null })) }).slice(0, 32);
}

/** Without when each browser was last used, which would change by asking. */
export function accountVersion({ phone, underWay, sessions }: AccountInfo): string {
  return sha256Canonical({ phone, underWay, sessions: sessions.map(({ browser, signedInAt }) => ({ browser, signedInAt })) }).slice(0, 32);
}

export const signInVersion = (signIn: PhoneSignIn | null): string => sha256Canonical(signIn).slice(0, 32);

export function connectionsVersion(agents: AgentConnection[], account: StoreAccountStatus | null): string {
  return sha256Canonical({ agents, account }).slice(0, 32);
}
