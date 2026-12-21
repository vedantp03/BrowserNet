import type { InspectResult, Order } from "@browsernet/contracts";
import { runBounded, sleep } from "./async.ts";
import type { NewEvent } from "./audit.ts";
import { createNotes, isIn, type Kernel } from "./kernel.ts";
import { cleanFailure, cleanHandoff, cleanOrder, failed, handedOff, ordered } from "./outcomes.ts";
import type { Change, PurchaseRow } from "./store.ts";
import { cleanText, describeError, maskCardNumbers } from "./text.ts";

const ABORT_GRACE_MS = 2_000;
/** After `orderWatchForMs`, a handed-off purchase is still looked at, but ever more rarely. */
const SLOWEST_WATCH_FACTOR = 150;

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

/** What a look at an order that is already known changes: a cancellation, or the refunded amount. */
function updateOrder(known: Order, seen: Order, state: "confirmed" | "cancelled"): Change | null {
  const data = { orderId: maskCardNumbers(known.id), refunded: seen.refunded, total: known.total };
  const refund: NewEvent[] = seen.refunded === known.refunded ? [] : [{ actor: "merchant", type: "order.refunded", data }];
  if (state === "confirmed" && seen.status === "cancelled") {
    return { to: "cancelled", actor: "merchant", fields: { order: { ...known, status: "cancelled", refunded: seen.refunded } }, data, events: refund };
  }
  return refund.length === 0 ? null : { fields: { order: { ...known, refunded: seen.refunded } }, events: refund };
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

/** Follows confirmed orders for `orderWatchForMs` and handed-off ones for as long as the service runs. */
export async function watch(kernel: Kernel, first: PurchaseRow): Promise<void> {
  const { id } = first.purchase;
  const { orderWatchIntervalMs, orderWatchForMs, quoteTimeoutMs, reconcileInitialMs } = kernel.timing;
  const stopping = kernel.stopping();
  let row = first;
  let delay = isIn(first, "handed_off") ? Math.min(reconcileInitialMs, orderWatchIntervalMs) : orderWatchIntervalMs;
  let otherOrderSeen = false;

  while (worthWatching(row) && kernel.route(row) !== null) {
    const age = kernel.clock().getTime() - Date.parse(row.purchase.settledAt ?? row.purchase.updatedAt);
    if (age >= orderWatchForMs && !isIn(row, "handed_off")) return;
    await sleep(delay, stopping);
    if (stopping.aborted) return;
    delay = age < orderWatchForMs ? orderWatchIntervalMs : Math.min(delay * 2, orderWatchIntervalMs * SLOWEST_WATCH_FACTOR);

    const seen = await inspect(kernel, row, quoteTimeoutMs);
    if (stopping.aborted) return;
    if (!otherOrderSeen && seen.kind === "order" && row.purchase.order !== null && seen.order.id !== row.purchase.order.id) {
      otherOrderSeen = true;
      await kernel.record(id, [{ actor: "system", type: "policy.unexpected_order", data: { orderId: maskCardNumbers(seen.order.id), total: seen.order.total } }]);
    }
    row = (await kernel.persist(id, (current) => lateChange(current, seen))).row;
  }
}
