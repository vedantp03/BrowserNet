import type { InspectResult, Order, Shipment } from "@browsernet/contracts";
import { runBounded, sleep } from "./async.ts";
import type { NewEvent } from "./audit.ts";
import { createNotes, isIn, type Kernel } from "./kernel.ts";
import { cleanFailure, cleanHandoff, cleanOrder, failed, handedOff, ordered } from "./outcomes.ts";
import type { Change, PurchaseRow } from "./store.ts";
import { cleanText, describeError, maskCardNumbers } from "./text.ts";

const ABORT_GRACE_MS = 2_000;
/** An order is looked at again after a tenth of its age, so news is late by a tenth at most until the longest interval applies. */
const WATCH_AGE_SHARE = 0.1;

type Seen = InspectResult | { kind: "error"; detail: string };

/** Looks at the merchant once. Never throws, and reports a "none" as conclusive only when it can be. */
async function inspect(kernel: Kernel, row: PurchaseRow, timeoutMs: number): Promise<Seen> {
  const { purchase, routeState } = row;
  const target = kernel.route(row);
  if (target === null || routeState === null) return { kind: "error", detail: "no adapter can look at this checkout" };
  const { merchant, adapter } = target;
  const notes = createNotes(kernel, purchase.id);
  const run = await runBounded((signal) => adapter.inspect(kernel.context(purchase, merchant, signal, notes), structuredClone(routeState)), {
    timeoutMs,
    graceMs: Math.min(ABORT_GRACE_MS, timeoutMs),
    stop: kernel.stopping(),
  });
  notes.close();
  await notes.flush();
  if (run.settled === null) return { kind: "error", detail: "the inspection did not finish in time" };
  if (run.settled.kind === "threw") {
    const { error, detail } = describeError(run.settled.error, purchase.card !== null);
    return { kind: "error", detail: `${error}: ${detail}` };
  }

  const result = run.settled.value;
  switch (result.kind) {
    case "order": {
      const order = cleanOrder(result.order, purchase, merchant);
      return order === null ? { kind: "error", detail: "the reported order could not be read" } : { kind: "order", order };
    }
    case "handoff":
      return { kind: "handoff", handoff: cleanHandoff(result.handoff, purchase) };
    case "none": {
      // An execute call that ignored its abort could still submit, and an aborted look saw too little.
      const conclusive = result.conclusive === true && run.aborted === null && !kernel.runaways.has(purchase.id);
      const failure = result.failure === undefined ? {} : { failure: cleanFailure(result.failure, purchase) };
      return { kind: "none", conclusive, detail: cleanText(String(result.detail), 300), ...failure };
    }
    default:
      return { kind: "error", detail: "the inspection result could not be read" };
  }
}

function noOrder(seen: Extract<InspectResult, { kind: "none" }>): Change {
  const failure = seen.failure ?? { code: "NO_ORDER_FOUND", message: "The merchant confirmed that no order was placed. Nothing was charged." };
  return failed(failure, { actor: "merchant" });
}

/** How a look at the merchant settles a submitted purchase. Null when it does not. */
function settle(seen: Seen, row: PurchaseRow): Change | null {
  if (seen.kind === "order") return ordered(seen.order, row.purchase, "inspect");
  if (seen.kind === "handoff") return handedOff(seen.handoff, { actor: "merchant" });
  return seen.kind === "none" && seen.conclusive ? noOrder(seen) : null;
}

/** Finds out what became of a submitted purchase, or hands it to the owner at the deadline. */
export async function reconcile(kernel: Kernel, row: PurchaseRow): Promise<void> {
  const { id } = row.purchase;
  const { reconcileInitialMs, reconcileMaxMs, reconcileDeadlineMs, quoteTimeoutMs } = kernel.timing;
  const stopping = kernel.stopping();
  const deadline = performance.now() + reconcileDeadlineMs;
  // One hanging inspection must not use up the whole deadline.
  const share = Math.min(quoteTimeoutMs, Math.max(reconcileDeadlineMs / 3, reconcileMaxMs));
  let delay = reconcileInitialMs;
  let lastSeen = "";

  while (performance.now() < deadline) {
    await sleep(Math.min(delay, deadline - performance.now()), stopping);
    if (stopping.aborted) return;
    delay = Math.min(delay * 2, reconcileMaxMs);

    const seen = await inspect(kernel, row, Math.min(share, Math.max(deadline - performance.now(), reconcileMaxMs)));
    const change = settle(seen, row);
    if (change !== null) {
      await kernel.persist(id, (current) => (isIn(current, "submitted") ? change : null));
      return;
    }
    if (stopping.aborted) return;
    const summary = { kind: seen.kind, detail: "detail" in seen ? seen.detail : "" };
    if (lastSeen !== JSON.stringify(summary)) await kernel.record(id, [{ actor: "system", type: "reconcile.unsettled", data: summary }]);
    lastSeen = JSON.stringify(summary);
  }

  const handoff = {
    reason: "OUTCOME_UNKNOWN",
    message: "The payment was submitted, but the merchant has not said whether there is an order. Check with the merchant before buying this again.",
  } as const;
  await kernel.persist(id, (current) => (isIn(current, "submitted") ? handedOff(handoff) : null));
}

function sameShipment(a: Shipment | undefined, b: Shipment | undefined): boolean {
  return a?.status === b?.status && a?.carrier === b?.carrier && a?.trackingNumber === b?.trackingNumber && a?.trackingUrl === b?.trackingUrl;
}

/** What a look at an order that is already known changes: a cancellation, the refunded amount, or news about the delivery. */
function updateOrder(known: Order, seen: Order, state: "confirmed" | "cancelled"): Change | null {
  const data = { orderId: maskCardNumbers(known.id), refunded: seen.refunded, total: known.total };
  const events: NewEvent[] = [];
  const order: Order = { ...known, refunded: seen.refunded };
  if (seen.refunded !== known.refunded) events.push({ actor: "merchant", type: "order.refunded", data });
  // A merchant that stops mentioning a parcel has not taken it back.
  if (seen.shipment !== undefined && !sameShipment(known.shipment, seen.shipment)) {
    order.shipment = seen.shipment;
    const { status, carrier, trackingNumber } = seen.shipment;
    const tracking = trackingNumber === undefined ? undefined : maskCardNumbers(trackingNumber);
    events.push({ actor: "merchant", type: `order.${status === "problem" ? "delivery_problem" : status}`, data: { orderId: data.orderId, carrier, tracking } });
  }
  if (state === "confirmed" && seen.status === "cancelled") {
    order.status = "cancelled";
    if (seen.cancelReason !== undefined) order.cancelReason = seen.cancelReason;
    return { to: "cancelled", actor: "merchant", fields: { order }, data: { ...data, reason: seen.cancelReason }, events };
  }
  if (state === "cancelled" && known.cancelReason === undefined && seen.cancelReason !== undefined) {
    order.cancelReason = seen.cancelReason;
    events.push({ actor: "merchant", type: "order.cancel_reason", data: { reason: seen.cancelReason } });
  }
  return events.length === 0 ? null : { fields: { order }, events };
}

function lateChange(current: PurchaseRow, seen: Seen): Change | null {
  const { state, order, handoff } = current.purchase;
  if (state === "handed_off") {
    if (seen.kind !== "handoff") return settle(seen, current);
    // A specific reason is not replaced by "unknown", and repeating the same one is no news.
    if (seen.handoff.reason === "OUTCOME_UNKNOWN" || (seen.handoff.reason === handoff?.reason && seen.handoff.continueUrl === handoff.continueUrl)) return null;
    return { fields: { handoff: seen.handoff }, events: [{ actor: "merchant", type: "handoff.updated", data: { reason: seen.handoff.reason } }] };
  }
  if ((state !== "confirmed" && state !== "cancelled") || order === null || seen.kind !== "order" || seen.order.id !== order.id) return null;
  return updateOrder(order, seen.order, state);
}

/** Whether something can still change at the merchant. A cancelled order is watched until its refund is complete. */
function worthWatching({ purchase }: PurchaseRow): boolean {
  if (purchase.state === "handed_off" || purchase.state === "confirmed") return true;
  return purchase.state === "cancelled" && purchase.order !== null && purchase.order.refunded < purchase.order.total;
}

/**
 * Follows confirmed orders for `orderWatchForMs` and handed-off ones for as long as the service runs.
 * After a restart it carries on from the last answer, so an order that is overdue is looked at right away.
 */
export async function watch(kernel: Kernel, first: PurchaseRow): Promise<void> {
  const { id } = first.purchase;
  const { orderWatchIntervalMs, orderWatchMaxIntervalMs, orderWatchForMs, quoteTimeoutMs, reconcileInitialMs } = kernel.timing;
  const stopping = kernel.stopping();
  const settledAt = Date.parse(first.purchase.settledAt ?? first.purchase.updatedAt);
  let row = first;
  let lastLook = Date.parse(first.purchase.orderCheckedAt ?? "") || settledAt;
  let otherOrderSeen = false;
  let handedOffJustNow = isIn(first, "handed_off");

  while (worthWatching(row) && kernel.route(row) !== null) {
    const now = kernel.clock().getTime();
    const age = now - Date.parse(row.purchase.settledAt ?? row.purchase.updatedAt);
    if (age >= orderWatchForMs && !isIn(row, "handed_off")) return;
    const interval = Math.max(orderWatchIntervalMs, Math.min(age * WATCH_AGE_SHARE, orderWatchMaxIntervalMs));
    const due = handedOffJustNow ? Math.min(reconcileInitialMs, interval) : lastLook + interval - now;
    // Never without a pause, and never longer than one interval, whatever the clock does in between.
    await sleep(Math.max(Math.min(orderWatchIntervalMs, reconcileInitialMs), Math.min(due, interval)), stopping);
    if (stopping.aborted) return;
    handedOffJustNow = false;

    const seen = await inspect(kernel, row, quoteTimeoutMs);
    if (stopping.aborted) return;
    lastLook = kernel.clock().getTime();
    if (!otherOrderSeen && seen.kind === "order" && row.purchase.order !== null && seen.order.id !== row.purchase.order.id) {
      otherOrderSeen = true;
      await kernel.record(id, [{ actor: "system", type: "policy.unexpected_order", data: { orderId: maskCardNumbers(seen.order.id), total: seen.order.total } }]);
    }
    const { row: next, changed } = await kernel.persist(id, (current) => lateChange(current, seen));
    row = next;
    if (!changed && seen.kind === "order" && seen.order.id === row.purchase.order?.id) await kernel.checked(id);
  }
}
