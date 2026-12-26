import { isOrderNumber, type Order, type OrderCandidate, type Shipment } from "@browsernet/contracts";
import { z } from "zod";
import { readable } from "./readable.ts";
import { siteHost } from "./store-domain.ts";
import { plain, webUrl } from "./text.ts";

const AmountsSchema = readable(z.object({ type: z.string(), amount: z.number().int() }));
const EventSchema = z.object({
  type: z.string().catch(""),
  status: z.string().catch(""),
  occurred_at: z.string().catch(""),
  carrier: z.string().optional().catch(undefined),
  tracking_number: z.string().optional().catch(undefined),
  tracking_url: z.string().optional().catch(undefined),
});

const OrderRecordSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional().catch(undefined),
  placed_at: z.string().optional().catch(undefined),
  seller: z.object({ name: z.string().optional(), domain: z.string().optional() }).optional().catch(undefined),
  status: z.string().optional().catch(undefined),
  payment_status: z.string().optional().catch(undefined),
  currency: z.string().optional().catch(undefined),
  totals: AmountsSchema,
  line_items: readable(
    z.object({
      item: z.object({ title: z.string() }).optional().catch(undefined),
      quantity: z.object({ original: z.number().optional(), total: z.number().optional(), fulfilled: z.number().optional() }).optional().catch(undefined),
    }),
  ),
  fulfillment: z.object({ events: readable(EventSchema), expectations: readable(z.object({ description: z.string() })) }).optional().catch(undefined),
  adjustments: readable(z.object({ type: z.string(), status: z.string().optional(), amount: z.number().int().optional().catch(undefined), totals: AmountsSchema, description: z.string().optional().catch(undefined) })),
  permalink_url: z.string().nullish().catch(null),
});
export type OrderRecord = z.infer<typeof OrderRecordSchema>;
export const OrderSearchSchema = z.object({ orders: readable(OrderRecordSchema) });

export interface Bought {
  /** Every host that the store is known by. */
  hosts: readonly string[];
  storeName: string;
  title: string;
  quantity: number;
  total: number;
  currency: string;
  /** When the owner got the payment page, in epoch milliseconds. No order of theirs from it can be older. */
  since: number;
}

/** Shop's clock and this one can differ a little. */
export const CLOCK_TOLERANCE_MS = 30_000;
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Two stores can have the same name, so that alone only counts when the order has no domain that says otherwise. */
function sellerIs({ seller }: OrderRecord, { hosts, storeName }: Pick<Bought, "hosts" | "storeName">): "the store" | "a namesake" | "another" {
  const { domain, name } = seller ?? {};
  const host = domain === undefined ? null : siteHost(`https://${domain}`);
  if (host !== null && hosts.includes(host)) return "the store";
  if (name === undefined || !same(name, storeName)) return "another";
  return host === null ? "the store" : "a namesake";
}

export const isFromStore = (record: OrderRecord, store: Pick<Bought, "hosts" | "storeName">): boolean => sellerIs(record, store) === "the store";

/** The checkout adds the variant to the product's title, and an order may not. */
function sameItem(ordered: string, wanted: string): boolean {
  const [a, b] = [ordered.trim().toLowerCase(), wanted.trim().toLowerCase()];
  return a !== "" && b !== "" && (a.startsWith(b) || b.startsWith(a));
}

/** The order's number, or undefined when the label is missing or only names what was bought. */
export function numberIn(label: string | null | undefined, titles: string[]): string | undefined {
  const text = plain(label ?? "", 60);
  return isOrderNumber(text) && !titles.some((title) => sameItem(title, text)) ? text : undefined;
}

/**
 * Everything the owner bought at this store since they got the payment page. It includes orders that do not
 * look like this purchase, because the owner can change a checkout before paying, and only they know. For the
 * same reason, a namesake is in it: it may be the store under a domain that BrowserNet has not seen.
 */
export function placedSince(records: OrderRecord[], bought: Bought, fallbackUrl: string): OrderCandidate[] {
  return records.flatMap((record) => {
    const placed = Date.parse(record.placed_at ?? "");
    const seller = sellerIs(record, bought);
    if (seller === "another" || !(placed >= bought.since - CLOCK_TOLERANCE_MS)) return [];
    const [line, ...others] = record.line_items;
    const exact =
      seller === "the store" &&
      line?.item !== undefined &&
      others.length === 0 &&
      sameItem(line.item.title, bought.title) &&
      (line.quantity?.original ?? line.quantity?.total) === bought.quantity &&
      totalOf(record) === bought.total &&
      record.currency === bought.currency;
    const items = record.line_items.map(({ item, quantity }) => `${quantity?.original ?? quantity?.total ?? 1} x ${item?.title ?? "an item"}`).join(", ");
    return { order: toOrder(record, { permalinkUrl: fallbackUrl, total: bought.total, currency: bought.currency }), placedAt: new Date(placed).toISOString(), items: plain(items, 300), exact };
  });
}

const totalOf = ({ totals }: OrderRecord): number | undefined => totals.find(({ type }) => type === "total")?.amount;

/** A label, a confirmation or a "fulfilled" line is no sign that anything has moved. */
const NOT_SENT_YET = /LABEL|CONFIRMED|PENDING|PRE_|PRETRANSIT|READY|SUBMITTED|FULFILLED|INFO_RECEIVED/i;
/** What will still be sent, unlike a label that was voided or a parcel that nobody tracks. */
const WAITING = /LABEL_(?!VOID)|CONFIRMED|PENDING|PRE_|PRETRANSIT|READY|SUBMITTED|INFO_RECEIVED/i;
const CANCELLED = /CANCEL|VOID/i;
const PROBLEM = /FAIL|ATTEMPT|NOT_DELIVERED|UNDELIVER|RETURN|EXCEPTION|LOST|CANCEL|ACTION_REQUIRED/i;
const MOVING = /TRANSIT|SHIPPED|PICKED_UP/i;

function shipmentStatus({ type, status }: z.infer<typeof EventSchema>): Shipment["status"] | null {
  // Several of Shop's own statuses share one type, so the status decides when there is one.
  const text = status === "" ? type : status;
  if (PROBLEM.test(text)) return "problem";
  if (/OUT_FOR_DELIVERY/i.test(text)) return "out_for_delivery";
  if (/DELAYED/i.test(text)) return "delayed";
  if (/DELIVERED/i.test(text)) return "delivered";
  if (NOT_SENT_YET.test(text)) return null;
  return MOVING.test(text) || MOVING.test(type) ? "shipped" : null;
}

/**
 * Every event is the latest known state of one parcel. The latest news counts, so that the owner hears about a
 * new parcel after one that was lost. Only when nothing else is on its way was the order delivered.
 */
function readShipment({ fulfillment, line_items }: OrderRecord): Shipment | undefined {
  const events = (fulfillment?.events ?? []).toSorted((a, b) => (Date.parse(a.occurred_at) || 0) - (Date.parse(b.occurred_at) || 0));
  const all = events.flatMap((event) => {
    const status = shipmentStatus(event);
    return status === null ? [] : [{ event, status }];
  });
  const kept = all.filter(({ event }) => !CANCELLED.test(event.status || event.type));
  const parcels = kept.length > 0 ? kept : all;
  const latest = parcels.at(-1);
  const shown = latest?.status === "delivered" ? (parcels.findLast(({ status }) => status !== "delivered" && status !== "problem") ?? latest) : latest;
  if (shown === undefined) return undefined;
  const unsent = line_items.some(({ quantity }) => quantity?.fulfilled !== undefined && quantity.fulfilled < (quantity.total ?? 0)) || events.some(({ status, type }) => WAITING.test(status || type));
  const { carrier, tracking_number, tracking_url } = shown.event;
  const url = webUrl(tracking_url);
  return {
    status: shown.status === "delivered" && unsent ? "shipped" : shown.status,
    ...(carrier === undefined || plain(carrier, 80) === "" ? {} : { carrier: plain(carrier, 80) }),
    ...(tracking_number === undefined || plain(tracking_number, 80) === "" ? {} : { trackingNumber: plain(tracking_number, 80) }),
    ...(url === null ? {} : { trackingUrl: url }),
  };
}

/** Shop's delivery estimates. There is one for each part of an order that comes on its own. */
function readArrival({ fulfillment }: OrderRecord): string {
  // In one order, or the same estimates in another one would look like news.
  const estimates = (fulfillment?.expectations ?? []).map(({ description }) => plain(description, 200)).toSorted().map((text) => {
    const day = z.iso.date().safeParse(text);
    // A time says nothing certain about the day where the owner lives, so it stays as it is.
    return day.success ? new Date(`${day.data}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }) : text;
  });
  return plain([...new Set(estimates)].filter((estimate) => estimate !== "").join("; "), 200);
}

function readRefunded(record: OrderRecord, total: number): number {
  // A voided payment was never collected, so none of the money is missing any more.
  if (/^(refunded|voided)$/i.test(record.payment_status ?? "")) return total;
  const refunds = record.adjustments.filter(({ type, status }) => /refund/i.test(type) && (status === undefined || /^completed?$/i.test(status)));
  const sum = refunds.reduce((all, { amount, totals }) => all + Math.abs(amount ?? totals.find(({ type }) => type === "total")?.amount ?? 0), 0);
  return Math.min(sum, total);
}

/** `fallback` fills in what Shop leaves out: it may not know the total, the currency or the order's page. */
export function toOrder(record: OrderRecord, fallback: { id?: string; permalinkUrl: string; total: number; currency: string }): Order {
  const total = totalOf(record) ?? fallback.total;
  const known = /^[A-Z]{3}$/.test(record.currency ?? "") && record.currency !== "XXX";
  const cancellation = record.adjustments.find(({ type }) => /cancel/i.test(type));
  const nothingLeft = record.line_items.length > 0 && record.line_items.every(({ quantity }) => quantity?.total === 0);
  // Not "partially_canceled", after which the rest of the order is still on its way.
  const cancelled = /^cancell?ed$/i.test(record.status ?? "") || (cancellation !== undefined && nothingLeft);
  const reason = plain(cancellation?.description ?? "", 300);
  const label = numberIn(record.label, record.line_items.flatMap(({ item }) => item?.title ?? []));
  const shipment = readShipment(record);
  const arrival = readArrival(record);
  return {
    id: fallback.id ?? record.id,
    ...(label === undefined ? {} : { label }),
    permalinkUrl: webUrl(record.permalink_url) ?? fallback.permalinkUrl,
    status: cancelled ? "cancelled" : "placed",
    total,
    currency: known && record.currency !== undefined ? record.currency : fallback.currency,
    refunded: readRefunded(record, total),
    ...(cancelled && reason !== "" ? { cancelReason: reason } : {}),
    ...(shipment === undefined ? {} : { shipment }),
    ...(arrival === "" ? {} : { arrival }),
  };
}
