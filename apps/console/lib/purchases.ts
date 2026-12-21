import { type Caution, formatMoney, isSettled, PURCHASE_STATES, type Purchase, type PurchaseState, sha256Canonical } from "@browsernet/contracts";
import type { Audit } from "./api.ts";
import { FAILURE_COPY, HANDOFF_COPY, STATE_COPY } from "./copy.ts";
import { formatDayTime } from "./format.ts";
import { plainText } from "./text.ts";

/** A handed-off purchase is still open for the owner, although BrowserNet has stopped working on it. */
const isOpen = (state: PurchaseState) => !isSettled(state) || state === "handed_off";
export const OPEN_STATES: readonly PurchaseState[] = PURCHASE_STATES.filter(isOpen);
export const FINISHED_STATES: readonly PurchaseState[] = PURCHASE_STATES.filter((state) => !isOpen(state));

export interface Groups {
  waiting: Purchase[];
  active: Purchase[];
}

const needsOwner = (purchase: Purchase) => purchase.state === "handed_off" || purchase.walletApprovalUrl !== null;

export function groupOpen(purchases: readonly Purchase[]): Groups {
  const byExpiry = (p: Purchase) => p.quote?.expiresAt ?? p.createdAt;
  return {
    // Soonest to expire first. New arrivals then join at the end instead of pushing others down.
    waiting: purchases.filter((p) => p.state === "awaiting_approval").sort((a, b) => byExpiry(a).localeCompare(byExpiry(b))),
    active: purchases
      .filter((p) => p.state !== "awaiting_approval" && isOpen(p.state))
      .sort((a, b) => Number(needsOwner(b)) - Number(needsOwner(a)) || b.updatedAt.localeCompare(a.updatedAt)),
  };
}

const CANCELLED_IS_NEWS_FOR_MS = 7 * 24 * 60 * 60_000;

/** Orders that the owner may still believe are coming. They are listed on their own, ahead of the history. */
export function splitCancelled(finished: readonly Purchase[], now: number): { cancelled: Purchase[]; rest: Purchase[] } {
  const isNews = (purchase: Purchase) => purchase.state === "cancelled" && now - Date.parse(purchase.updatedAt) < CANCELLED_IS_NEWS_FOR_MS;
  return { cancelled: finished.filter(isNews), rest: finished.filter((purchase) => !isNews(purchase)) };
}

/** Whether the merchant can still change what the page says, although BrowserNet has nothing left to do. */
export function mayChange(purchases: readonly Purchase[]): boolean {
  return purchases.some(({ state }) => state === "confirmed" || state === "cancelled" || state === "handed_off");
}

export function inProgress(purchases: readonly Purchase[]): boolean {
  return purchases.some((purchase) => !isSettled(purchase.state));
}

export function itemSummary(purchase: Purchase): string {
  const [first, ...rest] = purchase.quote?.lines ?? [];
  if (!first) return `${purchase.request.quantity} × ${purchase.request.sku}`;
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
    case "awaiting_approval":
      return `Pay ${merchant}${withAmount}?`;
    case "approved":
    case "paying":
    case "submitted":
      return `Paying ${merchant}${withAmount}`;
    case "confirmed":
      return amount === null ? "Order placed" : `Order placed for ${amount}`;
    case "cancelled":
      return `${merchant} cancelled your order`;
    case "abandoned":
      return purchase.submittedAt === null ? "Nothing was bought" : "This purchase was closed";
    case "handed_off":
      return purchase.handoff ? HANDOFF_COPY[purchase.handoff.reason].title : STATE_COPY.handed_off.sentence;
    case "failed":
      return purchase.failure ? FAILURE_COPY[purchase.failure.code].title : STATE_COPY.failed.sentence;
  }
}

export interface CautionCopy {
  text: string;
  /** The earlier purchase it is about. */
  purchaseId: string | null;
}

export function cautionCopy(caution: Caution, merchantName: string): CautionCopy {
  if (caution.code === "MERCHANT_CANCELS_ORDERS") {
    const orders = caution.orders === 1 ? "the only order" : `${caution.cancelled} of the last ${caution.orders} orders`;
    return { text: `${plainText(merchantName, 120)} cancelled ${orders} that BrowserNet placed there, after confirming ${caution.cancelled === 1 ? "it" : "them"}.`, purchaseId: null };
  }
  const when = formatDayTime(caution.at);
  switch (caution.state) {
    case "confirmed":
      return { text: `You already bought this item here. That purchase was requested on ${when}.`, purchaseId: caution.purchaseId };
    case "handed_off":
    case "submitted":
      return { text: `You may already have paid for this item here. That purchase was requested on ${when}, and its outcome was not settled.`, purchaseId: caution.purchaseId };
    default:
      return { text: `Another purchase of this item here was already under way. It was requested on ${when}.`, purchaseId: caution.purchaseId };
  }
}

/** The one thing every stopped purchase has to answer: did a payment go out? */
export function paymentFact(purchase: Purchase): string {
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
