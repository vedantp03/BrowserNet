import type { Order, Shipment } from "@browsernet/contracts";
import type { FulfillmentEvent, OrderResponse } from "./wire.ts";

/** Event types are an open list. One that is not here says nothing that BrowserNet could repeat to the owner. */
const SHIPMENT_STATUS: ReadonlyMap<string, Shipment["status"]> = new Map([
  ["shipped", "shipped"],
  ["in_transit", "shipped"],
  ["delivered", "delivered"],
  ["failed_attempt", "problem"],
  ["canceled", "problem"],
  ["undeliverable", "problem"],
  ["returned_to_sender", "problem"],
]);

/**
 * An order is cancelled when the merchant says so, or when a completed cancellation has left none of its
 * items. A cancellation of some items is not one, and neither is a return, which leaves no items either.
 */
export function readCancellation({ status, adjustments, line_items }: OrderResponse): Pick<Order, "status" | "cancelReason"> {
  const cancellations = adjustments.filter((entry) => entry.type === "cancellation" && entry.status === "completed");
  const nothingLeft = line_items.length > 0 && line_items.every((line) => line.status === "removed");
  if ((status ?? (cancellations.length > 0 && nothingLeft ? "cancelled" : "placed")) === "placed") return { status: "placed" };
  const cancelReason = cancellations.map(({ description }) => description?.trim() ?? "").find((text) => text !== "");
  return { status: "cancelled", ...(cancelReason === undefined ? {} : { cancelReason }) };
}

/**
 * Sums up the parcels of an order: a problem with any of them comes first, and the order is delivered only
 * when every parcel is and nothing is still to be sent.
 */
export function readShipment({ fulfillment, line_items }: OrderResponse): Shipment | undefined {
  const parcels = new Map<string, FulfillmentEvent>();
  const events = (fulfillment?.events ?? []).filter(({ type }) => SHIPMENT_STATUS.has(type));
  const numbers = [...new Set(events.flatMap(({ tracking_number }) => tracking_number ?? []))];
  // The order of events is not promised. Of two at the same moment, the later entry is the newer one.
  for (const event of events.toSorted((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at))) {
    // An event without a number is about the only parcel there is, or about an unnamed one.
    const key = event.tracking_number ?? (numbers.length === 1 ? numbers[0] : undefined) ?? "";
    const earlier = parcels.get(key);
    parcels.set(key, {
      type: event.type,
      occurred_at: event.occurred_at,
      carrier: event.carrier ?? earlier?.carrier,
      tracking_number: event.tracking_number ?? earlier?.tracking_number,
      tracking_url: event.tracking_url ?? earlier?.tracking_url,
    });
  }
  const latest = [...parcels.values()];
  const withStatus = (status: Shipment["status"]) => latest.findLast(({ type }) => SHIPMENT_STATUS.get(type) === status);
  const unsent = line_items.some(({ status }) => status === "processing" || status === "partial");
  const shown = withStatus("problem") ?? withStatus("delayed") ?? withStatus("out_for_delivery") ?? withStatus("shipped") ?? withStatus("delivered");
  if (shown === undefined) return undefined;
  const status = SHIPMENT_STATUS.get(shown.type) ?? "shipped";
  return {
    status: status === "delivered" && unsent ? "shipped" : status,
    ...(shown.carrier === undefined ? {} : { carrier: shown.carrier }),
    ...(shown.tracking_number === undefined ? {} : { trackingNumber: shown.tracking_number }),
    ...(shown.tracking_url === undefined || !URL.canParse(shown.tracking_url) ? {} : { trackingUrl: shown.tracking_url }),
  };
}
