import { formatMoney, isSettled, PURCHASE_STATES, type Purchase, type PurchaseState, sha256Canonical } from "@browsernet/contracts";
import type { Audit } from "./api.ts";
import { FAILURE_COPY, HANDOFF_COPY, STATE_COPY } from "./copy.ts";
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
  return sha256Canonical(value).slice(0, 32);
}
