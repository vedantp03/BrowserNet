import type { Order, OrderCandidate, Purchase } from "@browsernet/contracts";
import type { NewEvent } from "./audit.ts";
import { ordered } from "./outcomes.ts";
import type { Change, PurchaseRow } from "./store.ts";
import { maskCardNumbers } from "./text.ts";

/**
 * Which order belongs to which purchase, for merchants that the owner pays. BrowserNet submits nothing there,
 * so it only knows what the merchant and the owner's order history say. Two mistakes would be costly:
 * reporting an order that belongs to something else, and calling a paid purchase unpaid.
 */

/** The same order can have one ID at the checkout and another in the order history, but it has only one number. */
export function isSameOrder(a: Order, b: Order): boolean {
  if (a.id === b.id || (a.label !== undefined && a.label === b.label)) return true;
  // A link without a path is only the store's front page.
  return a.permalinkUrl === b.permalinkUrl && new URL(a.permalinkUrl).pathname !== "/";
}

/** Without a number on both sides, two orders over the same amount cannot be told apart. */
function mayBeSameOrder(a: Order, b: Order): boolean {
  return isSameOrder(a, b) || ((a.label === undefined || b.label === undefined) && a.total === b.total && a.currency === b.currency);
}

export function holderOf(order: Order, others: PurchaseRow[]): PurchaseRow | undefined {
  return others.find(({ purchase }) => purchase.order !== null && isSameOrder(purchase.order, order));
}

/** Whether an order that fits `mine` exactly could just as well be this other purchase's. */
export function couldClaim(other: Purchase, order: Order): boolean {
  if (other.order !== null) return mayBeSameOrder(other.order, order);
  return other.state === "handed_off" && other.quote?.totals.total === order.total && other.quote.currency === order.currency;
}

export interface Unsettled {
  candidates: OrderCandidate[] | undefined;
  /** Set when the owner can no longer pay at the checkout. */
  closed: { detail: string; unpaid: boolean } | null;
}

export interface Now {
  at: Date;
  /** How long after the checkout is over an order may still show up. */
  graceMs: number;
}

/** What a look that found no certain order means for a purchase that waits for the owner's payment. */
export function weigh({ purchase }: PurchaseRow, seen: Unsettled, others: PurchaseRow[], { at, graceMs }: Now): Change | null {
  const free = seen.candidates?.filter(({ order }) => holderOf(order, others) === undefined);
  if (seen.closed !== null) {
    const [only, ...more] = (free ?? []).filter(({ exact }) => exact);
    // While the checkout can still be paid, even a perfect match may be something that the owner bought elsewhere.
    if (only !== undefined && more.length === 0 && !others.some((other) => couldClaim(other.purchase, only.order))) return ordered(only.order, purchase, "history");
  }

  const fields: NonNullable<Change["fields"]> = {};
  const events: NewEvent[] = [];
  if (free !== undefined && JSON.stringify(free) !== JSON.stringify(purchase.candidates)) {
    fields.candidates = free;
    events.push({ actor: "system", type: "order.candidates", data: { orders: free.map(({ order, exact }) => ({ orderId: maskCardNumbers(order.id), total: order.total, exact })) } });
  }
  if (seen.closed !== null) {
    const { detail, unpaid } = seen.closed;
    if (purchase.payableUntil === null) {
      fields.payableUntil = at.toISOString();
      fields.handoff = { reason: "CHECKOUT_OVER", message: "The store's payment page is closed, and no order has shown up yet. If you paid, the order can take a while to appear." };
      events.push({ actor: "merchant", type: "handoff.updated", data: { reason: "CHECKOUT_OVER", detail } });
    } else if (unpaid && (free ?? purchase.candidates).length === 0 && at.getTime() - Date.parse(purchase.payableUntil) >= graceMs) {
      return { to: "abandoned", actor: "merchant", data: { action: "closed", detail } };
    }
  }
  return events.length === 0 ? null : { fields, events };
}
