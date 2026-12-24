import { z } from "zod";
import {
  CurrencySchema,
  LineSchema,
  replaceUnseen,
  TotalsSchema,
  totalsAddUp,
  type Buyer,
  type Line,
  type ObservedCheckout,
  type PurchaseRequest,
  type Totals,
} from "@browsernet/contracts";
import {
  CARD_HANDLER,
  CardHandlerSchema,
  FulfillmentSchema,
  LineItemsSchema,
  TotalEntriesSchema,
  type Checkout,
  type ShippingMethod,
} from "./wire.ts";

/** The checkout breaks the protocol, so its numbers cannot be trusted. Messages are fixed text. */
export class ProtocolProblem extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolProblem";
  }
}

/** Drops control characters, bidirectional overrides and zero-width characters, then limits the length. */
export function cleanText(text: string, maxLength: number): string {
  const visible = replaceUnseen(text.replace(/\p{Cs}+/gu, " "), " ").replace(/\s+/g, " ").trim();
  let kept = "";
  for (const character of visible) {
    if (kept.length + character.length > maxLength) break;
    kept += character;
  }
  return kept.trim();
}

/** A link is only shown to the owner when it is an http(s) page on the merchant's own origin. */
export function merchantUrl(raw: string | null | undefined, merchantOrigin: string): string | null {
  if (typeof raw !== "string" || raw.length > 2048 || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.origin !== merchantOrigin || url.username !== "" || url.password !== "") return null;
  return url.href;
}

export interface CardHandler {
  id: string;
  tokenizeUrl: string;
  origin: string;
}

/** The first usable sandbox card handler. Every other handler in the registry is skipped. */
export function findCardHandler(checkout: Checkout): CardHandler | null {
  const entries = z.array(z.unknown()).safeParse(checkout.ucp.payment_handlers[CARD_HANDLER]);
  for (const entry of entries.success ? entries.data : []) {
    const handler = CardHandlerSchema.safeParse(entry);
    if (!handler.success || !URL.canParse(handler.data.config.tokenize_url)) continue;
    const url = new URL(handler.data.config.tokenize_url);
    if (url.protocol !== "https:" && url.protocol !== "http:") continue;
    if (url.username !== "" || url.password !== "") continue;
    return { id: handler.data.id, tokenizeUrl: url.href, origin: url.origin };
  }
  return null;
}

function readLines(checkout: Checkout): Line[] {
  const items = LineItemsSchema.safeParse(checkout.line_items);
  if (!items.success) throw new ProtocolProblem("The merchant's checkout has missing or malformed items.");
  return items.data.map(({ item, quantity }) => {
    const unit = item.quantity_unit;
    if (unit && (unit.unit !== "C62" || (unit.scale ?? 0) !== 0)) {
      throw new ProtocolProblem("The merchant sells this item by measure, which BrowserNet does not support.");
    }
    const line = LineSchema.safeParse({ sku: item.id, title: cleanText(item.title, 200) || item.id, quantity, unitPrice: item.price });
    if (!line.success) throw new ProtocolProblem("The merchant's checkout has missing or malformed items.");
    return line.data;
  });
}

function readTotals(checkout: Checkout): Totals {
  const entries = TotalEntriesSchema.safeParse(checkout.totals);
  if (!entries.success) throw new ProtocolProblem("The merchant's checkout has missing or malformed totals.");
  const count = (type: string) => entries.data.filter((entry) => entry.type === type).length;
  if (count("total") !== 1 || count("subtotal") !== 1) {
    throw new ProtocolProblem("The merchant's checkout does not state exactly one subtotal and one total.");
  }
  const sums: Totals = { subtotal: 0, shipping: 0, tax: 0, discount: 0, total: 0 };
  for (const { type, amount } of entries.data) {
    switch (type) {
      case "discount":
      case "items_discount":
        sums.discount += Math.abs(amount);
        continue;
      case "subtotal":
      case "tax":
      case "total":
        if (amount < 0) throw new ProtocolProblem("The merchant's checkout has a negative charge.");
        sums[type] += amount;
        continue;
      case "fulfillment":
      case "fee":
        // A fee has no field of its own in the contract. The architecture counts handling as shipping.
        if (amount < 0) throw new ProtocolProblem("The merchant's checkout has a negative charge.");
        sums.shipping += amount;
        continue;
      default:
        // The owner could not be told what this is, so it must not be folded into another field.
        if (amount !== 0) throw new ProtocolProblem("The merchant's checkout has a kind of charge that BrowserNet does not know.");
    }
  }
  const totals = TotalsSchema.safeParse(sums);
  if (!totals.success || !totalsAddUp(totals.data)) throw new ProtocolProblem("The merchant's totals do not add up.");
  return totals.data;
}

export interface CheckoutContents {
  lines: Line[];
  totals: Totals;
  currency: string;
}

/** Throws ProtocolProblem unless every line and total is present, well formed and consistent. */
export function readContents(checkout: Checkout): CheckoutContents {
  const currency = CurrencySchema.safeParse(checkout.currency);
  if (!currency.success) throw new ProtocolProblem("The merchant's checkout has no valid currency.");
  const lines = readLines(checkout);
  const totals = readTotals(checkout);
  const sumOfLines = lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0);
  if (sumOfLines !== totals.subtotal) throw new ProtocolProblem("The merchant's subtotal does not match its items.");
  return { lines, totals, currency: currency.data };
}

/** Only the grand total, for a checkout that is already over and whose other numbers no longer matter. */
export function readGrandTotal(checkout: { currency?: unknown; totals?: unknown }): { total: number; currency: string } | null {
  const currency = CurrencySchema.safeParse(checkout.currency);
  const entries = TotalEntriesSchema.safeParse(checkout.totals);
  if (!currency.success || !entries.success) return null;
  const [entry, ...others] = entries.data.filter(({ type }) => type === "total");
  if (entry === undefined || others.length > 0 || entry.amount < 0) return null;
  return { total: entry.amount, currency: currency.data };
}

export function toObserved(contents: CheckoutContents, endpoint: string, handler: CardHandler): ObservedCheckout {
  return { merchantOrigin: new URL(endpoint).origin, paymentOrigin: handler.origin, ...contents };
}

/** UCP wants E.164. A number that cannot be converted without guessing is left out. */
function toE164(phone: string, country: string): string | undefined {
  const compact = phone.replace(/[\s().-]/g, "");
  if (/^\+[1-9]\d{6,14}$/.test(compact)) return compact;
  if (country !== "US" && country !== "CA") return undefined;
  if (/^[2-9]\d{9}$/.test(compact)) return `+1${compact}`;
  return /^1[2-9]\d{9}$/.test(compact) ? `+${compact}` : undefined;
}

function toDestination(buyer: Buyer) {
  const { address } = buyer;
  return {
    first_name: buyer.firstName,
    last_name: buyer.lastName,
    street_address: address.line1,
    ...(address.line2 === undefined ? {} : { extended_address: address.line2 }),
    address_locality: address.city,
    address_region: address.region,
    postal_code: address.postalCode,
    address_country: address.country,
  };
}

function cheapestOption(options: NonNullable<NonNullable<ShippingMethod["groups"]>[number]["options"]>): string {
  let best: { id: string; price: number } | null = null;
  for (const option of options) {
    const prices = (option.totals ?? []).filter(({ type, amount }) => type === "total" && amount >= 0);
    const price = prices.length === 1 ? prices[0]?.amount : undefined;
    if (price !== undefined && (best === null || price < best.price)) best = { id: option.id, price };
  }
  if (best === null) throw new ProtocolProblem("The merchant's delivery options have no prices.");
  return best.id;
}

/**
 * The next Update Checkout body, or null when the checkout needs nothing more from us. Update replaces
 * the whole checkout, so every body repeats the buyer, the item, the address and earlier selections.
 */
export function nextUpdate(checkout: Checkout, request: PurchaseRequest, buyer: Buyer, addressSent: boolean): object | null {
  const fulfillment = FulfillmentSchema.safeParse(checkout.fulfillment);
  if (!fulfillment.success) throw new ProtocolProblem("The merchant's delivery information is malformed.");
  const items = LineItemsSchema.safeParse(checkout.line_items);
  const lineId = items.success ? items.data.find(({ item }) => item.id === request.sku)?.id : undefined;
  const phone = buyer.phone === undefined ? undefined : toE164(buyer.phone, buyer.address.country);
  const ours = toDestination(buyer);

  let needsSelection = false;
  const shipping = (fulfillment.data?.methods ?? []).filter(({ type }) => type === "shipping");
  const methods = shipping.map((method) => {
    const known = (method.destinations ?? []).filter(({ id }) => id !== undefined);
    const match = known.find((d) => d.street_address === ours.street_address && d.postal_code === ours.postal_code);
    const destinationId = method.selected_destination_id ?? match?.id;
    if (addressSent && !method.selected_destination_id && destinationId !== undefined) needsSelection = true;
    const groups = (method.groups ?? []).flatMap((group) => {
      if (group.selected_option_id) return [{ id: group.id, selected_option_id: group.selected_option_id }];
      // Options listed before the merchant has the address are provisional, so nothing is chosen yet.
      if (!addressSent || !group.options || group.options.length === 0) return [];
      needsSelection = true;
      return [{ id: group.id, selected_option_id: cheapestOption(group.options) }];
    });
    return {
      ...(method.id === undefined ? {} : { id: method.id }),
      type: "shipping",
      ...(method.line_item_ids ? { line_item_ids: method.line_item_ids } : {}),
      destinations: [{ ...(destinationId === undefined ? {} : { id: destinationId }), ...ours }],
      ...(destinationId === undefined ? {} : { selected_destination_id: destinationId }),
      ...(groups.length === 0 ? {} : { groups }),
    };
  });
  if (addressSent && !needsSelection) return null;

  return {
    buyer: {
      email: buyer.email,
      first_name: buyer.firstName,
      last_name: buyer.lastName,
      ...(phone === undefined ? {} : { phone_number: phone }),
    },
    line_items: [{ ...(lineId === undefined ? {} : { id: lineId }), item: { id: request.sku }, quantity: request.quantity }],
    fulfillment: { methods: methods.length > 0 ? methods : [{ type: "shipping", destinations: [ours] }] },
  };
}
