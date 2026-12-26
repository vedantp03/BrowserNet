import { formatMoney, LineSchema, OrderSchema, parseDisplayedMoney, PurchaseRequestSchema, ShipmentSchema, TotalsSchema } from "@browsernet/contracts";
import type { Failure, Line, Merchant, Order, RouteContext, Totals } from "@browsernet/contracts";
import { OrderTextSchema, SummarySchema } from "./page-script.ts";
import type { SummaryText } from "./page-script.ts";
import { fillPath } from "./profile.ts";
import type { CheckoutProfile } from "./profile.ts";
import { Stop } from "./stop.ts";
import { cleanText, hasLongNumber, mentionsCardNumber, sameText } from "./text.ts";

type Rows = SummaryText["rows"];

/** Undefined when no such row is shown. A row that is shown twice cannot be trusted. */
function shownValue(rows: Rows, label: string): string | undefined {
  const matches = rows.filter((row) => sameText(row.label, label));
  if (matches.length > 1) throw new Stop("CHECKOUT_UI_CHANGED", `The shop shows "${label}" more than once.`);
  return matches[0]?.value;
}

function amount(rows: Rows, label: string, currency: string): number {
  const shown = shownValue(rows, label);
  const parsed = shown === undefined ? null : parseDisplayedMoney(shown, currency);
  if (parsed === null) throw new Stop("CHECKOUT_UI_CHANGED", `The shop does not show a readable amount for "${label}".`);
  return parsed;
}

export function parseSummaryText(text: string): SummaryText {
  return SummarySchema.parse(JSON.parse(text));
}

/** Whether a delivery price is already part of the total. Otherwise an option still has to be chosen. */
export function showsDeliveryPrice(summary: SummaryText, profile: CheckoutProfile, currency: string): boolean {
  const shown = shownValue(summary.rows, profile.summary.rows.shipping[0] ?? "");
  return shown !== undefined && parseDisplayedMoney(shown, currency) !== null;
}

export function readLines(summary: SummaryText, profile: CheckoutProfile, ctx: Pick<RouteContext, "merchant" | "request">): Line[] {
  const { cells } = profile.summary;
  const { currency } = ctx.merchant;
  const lines = summary.items.map((item): Line => {
    const quantity = (item.cells[cells.quantity] ?? "").trim();
    const line = LineSchema.safeParse({
      sku: item.sku,
      title: cleanText(item.cells[cells.title] ?? "", 200),
      quantity: /^\d{1,4}$/.test(quantity) ? Number(quantity) : null,
      unitPrice: parseDisplayedMoney(item.cells[cells.unitPrice] ?? "", currency),
    });
    // A page could put the typed card number here. A long number is a real SKU only when it was asked for.
    const skuIsPlain = item.sku === ctx.request.sku || (PurchaseRequestSchema.shape.sku.safeParse(item.sku).success && !hasLongNumber(item.sku));
    if (!line.success || !skuIsPlain) throw new Stop("CHECKOUT_UI_CHANGED", "The shop's order summary has an item that BrowserNet cannot read.");
    return line.data;
  });
  if (lines.length === 0) throw new Stop("CHECKOUT_UI_CHANGED", "The shop's order summary is missing or shows no items.");
  return lines;
}

export function readTotals(summary: SummaryText, profile: CheckoutProfile, currency: string): Totals {
  const { rows } = profile.summary;
  const [firstShipping = "", ...otherShipping] = rows.shipping;
  const surcharges = otherShipping.filter((label) => shownValue(summary.rows, label) !== undefined);
  const discount = shownValue(summary.rows, rows.discount);
  const discountAmount = discount === undefined ? 0 : parseDisplayedMoney(discount.trim().replace(/^[-\u2212\u2013]\s*/, ""), currency);
  if (discountAmount === null) throw new Stop("CHECKOUT_UI_CHANGED", `The shop does not show a readable amount for "${rows.discount}".`);
  return TotalsSchema.parse({
    subtotal: amount(summary.rows, rows.subtotal, currency),
    shipping: [firstShipping, ...surcharges].reduce((sum, label) => sum + amount(summary.rows, label, currency), 0),
    tax: amount(summary.rows, rows.tax, currency),
    discount: discountAmount,
    total: amount(summary.rows, rows.total, currency),
  });
}

/** The parts of an order page that may be missing. One that cannot be read is left out, so that it never hides the order. */
function readOrderNews(rows: Rows, { order }: CheckoutProfile, cancelled: boolean): Pick<Order, "cancelReason" | "shipment"> {
  const raw = (label: string | undefined): string => {
    const matches = label === undefined ? [] : rows.filter((row) => sameText(row.label, label));
    return matches.length === 1 ? (matches[0]?.value ?? "").trim() : "";
  };
  const shown = (label: string | undefined, maxLength: number): string | undefined => cleanText(raw(label), maxLength) || undefined;
  const cancelReason = cancelled ? shown(order.cancelReason, 300) : undefined;
  const news: Pick<Order, "cancelReason" | "shipment"> = cancelReason === undefined ? {} : { cancelReason };
  const { shipment } = order;
  if (shipment === undefined) return news;
  const label = shown(shipment.status, 80);
  const status = ShipmentSchema.shape.status.options.find((option) => label !== undefined && sameText(shipment.statuses[option] ?? "", label));
  if (status === undefined) return news;
  const carrier = shown(shipment.carrier, 80);
  // Real tracking numbers are as long as card numbers, so only core, which knows the card, can tell them apart.
  const trackingNumber = raw(shipment.trackingNumber).slice(0, 80) || undefined;
  return { ...news, shipment: { status, ...(carrier === undefined ? {} : { carrier }), ...(trackingNumber === undefined ? {} : { trackingNumber }) } };
}

/** Null unless the page shows one complete, readable order. */
export function readOrder(raw: unknown, merchant: Merchant, profile: CheckoutProfile): Order | null {
  const page = OrderTextSchema.safeParse(raw);
  if (!page.success || page.data.origin !== merchant.origin) return null;
  const { id: ids, status: statuses, rows } = page.data;
  const id = ids[0]?.trim() ?? "";
  if (ids.length !== 1 || statuses.length !== 1 || !/^[A-Za-z0-9._-]{1,100}$/.test(id) || mentionsCardNumber(id)) return null;
  const named = Object.entries(profile.order.statuses).find(([, label]) => sameText(label, statuses[0] ?? ""));
  try {
    const order = OrderSchema.safeParse({
      id,
      // Built from the profile, because a link on the page could lead anywhere.
      permalinkUrl: merchant.origin + fillPath(profile.paths.order, { orderId: id }),
      status: named?.[0],
      total: amount(rows, profile.order.total, merchant.currency),
      currency: merchant.currency,
      refunded: amount(rows, profile.order.refunded, merchant.currency),
      ...readOrderNews(rows, profile, named?.[0] === "cancelled"),
    });
    return order.success ? order.data : null;
  } catch (error) {
    if (error instanceof Stop) return null;
    throw error;
  }
}

/** Says what is different between the summary that core checked and the one just before the click. */
export function describeChange(checked: string, now: string, profile: CheckoutProfile, ctx: Pick<RouteContext, "merchant" | "request">): Failure {
  const { currency } = ctx.merchant;
  const nothingSent = "so BrowserNet did not pay. Nothing was sent.";
  try {
    const before = parseSummaryText(checked);
    const after = parseSummaryText(now);
    const [oldTotals, newTotals] = [readTotals(before, profile, currency), readTotals(after, profile, currency)];
    if (JSON.stringify(oldTotals) !== JSON.stringify(newTotals)) {
      return {
        code: "TOTAL_MISMATCH",
        message: `The price changed at the last moment, ${nothingSent}`,
        expected: formatMoney(oldTotals.total, currency),
        observed: formatMoney(newTotals.total, currency),
      };
    }
    if (JSON.stringify(readLines(before, profile, ctx)) !== JSON.stringify(readLines(after, profile, ctx))) {
      return { code: "ITEM_MISMATCH", message: `The items changed at the last moment, ${nothingSent}` };
    }
  } catch {
    // Falls through: the new summary cannot be read, which is a change as well.
  }
  return { code: "CHECKOUT_UI_CHANGED", message: `The payment page changed at the last moment, ${nothingSent}` };
}
