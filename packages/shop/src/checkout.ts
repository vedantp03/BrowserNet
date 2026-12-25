import { CurrencySchema, LineSchema, TotalsSchema, totalsAddUp, type Failure, type ObservedCheckout, type Review, type Totals } from "@browsernet/contracts";
import { z } from "zod";
import { readable } from "./readable.ts";
import { MessagesSchema, type ShopMessage } from "./client.ts";
import { siteHost } from "./store-domain.ts";
import { plain, webUrl } from "./text.ts";

/** The checkout document breaks its own rules, so its numbers cannot be shown to the owner as the store's. */
export class UnreadableCheckout extends Error {
  constructor(what: string) {
    super(`The store's checkout ${what}.`);
    this.name = "UnreadableCheckout";
  }
}

const TotalSchema = z.object({ type: z.string(), amount: z.number().int(), display_text: z.string().optional().catch(undefined) });
const OptionSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional().catch(undefined),
  description: z.object({ plain: z.string().optional() }).optional().catch(undefined),
  totals: readable(TotalSchema),
});
const GroupSchema = z.looseObject({ id: z.string().min(1), selected_option_id: z.string().nullish(), options: z.array(OptionSchema).nullish() });
const MethodSchema = z.looseObject({
  type: z.string(),
  selected_destination_id: z.string().nullish(),
  destinations: z.array(z.looseObject({ id: z.string().optional() })).nullish(),
  groups: z.array(GroupSchema).nullish(),
});

/** Loose, because an update has to send back every field, including the ones that BrowserNet does not know. */
export const CheckoutSchema = z.looseObject({
  /** Holds a key that opens the checkout. Never log it. */
  id: z.string().min(1).max(2_000),
  status: z.string(),
  currency: z.unknown(),
  line_items: z.unknown(),
  totals: z.unknown(),
  fulfillment: z.looseObject({ methods: z.array(MethodSchema).nullish() }).nullish(),
  messages: MessagesSchema,
  links: readable(z.object({ type: z.string(), title: z.string().optional(), url: z.string() })),
  /** Holds the same key. */
  continue_url: z.string().nullish().catch(null),
  expires_at: z.iso.datetime({ offset: true }).nullish().catch(null),
  order: z.object({ id: z.string().min(1), label: z.string().optional().catch(undefined), permalink_url: z.string().nullish().catch(null) }).nullish().catch(null),
});
export type Checkout = z.infer<typeof CheckoutSchema>;

/** One of the owner's saved addresses, exactly as Shop returned it. */
export type Destination = Record<string, unknown> & { id: string };

export const AddressSchema = z.looseObject({
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  street_address: z.string().nullish(),
  extended_address: z.string().nullish(),
  address_locality: z.string().nullish(),
  address_region: z.string().nullish(),
  postal_code: z.string().nullish(),
  address_country: z.string().nullish(),
});

export function describeAddress(address: z.infer<typeof AddressSchema>): string {
  const name = [address.first_name, address.last_name];
  const place = [address.address_region, address.postal_code];
  const parts = [name, [address.street_address], [address.extended_address], [address.address_locality], place, [address.address_country]];
  return plain(parts.map((part) => part.filter(Boolean).join(" ")).filter((part) => part !== "").join(", "), 400);
}

/**
 * What makes two addresses the same place and person. Stores file the owner's address under an ID of their
 * own, so IDs say nothing. Only case and spacing are forgiven.
 */
export function addressKey(address: unknown): string | null {
  const parsed = AddressSchema.safeParse(address);
  if (!parsed.success || !parsed.data.street_address) return null;
  const { first_name, last_name, street_address, extended_address, address_locality, address_region, postal_code, address_country } = parsed.data;
  const parts = [first_name, last_name, street_address, extended_address, address_locality, address_region, postal_code, address_country];
  return JSON.stringify(parts.map((part) => (part ?? "").trim().replace(/\s+/g, " ").toLowerCase()));
}

const LinesSchema = z
  .array(
    z.object({
      item: z.object({ id: z.string().min(1).max(128), title: z.string(), price: z.number().int().min(0), image_url: z.string().nullish().catch(null) }),
      quantity: z.number().int().min(1),
    }),
  )
  .min(1);

/** Sorts the store's own charges into the five kinds that BrowserNet compares. The owner sees the store's labels in `review.charges`. */
function readTotals(raw: unknown): Totals {
  const entries = z.array(TotalSchema).safeParse(raw);
  if (!entries.success) throw new UnreadableCheckout("has no readable totals");
  const only = (type: string): number => {
    const [entry, ...others] = entries.data.filter((candidate) => candidate.type === type);
    if (entry === undefined || others.length > 0) throw new UnreadableCheckout(`does not state exactly one ${type}`);
    return entry.amount;
  };
  const sums = { subtotal: only("subtotal"), shipping: 0, tax: 0, discount: 0, total: only("total") };
  for (const { type, amount } of entries.data) {
    if (type === "subtotal" || type === "total") continue;
    if (type === "discount" || type === "items_discount" || amount < 0) sums.discount += Math.abs(amount);
    else if (type === "tax") sums.tax += amount;
    else sums.shipping += amount;
  }
  const totals = TotalsSchema.safeParse(sums);
  if (!totals.success || !totalsAddUp(totals.data)) throw new UnreadableCheckout("has totals that do not add up");
  return totals.data;
}

/** The total that a completed checkout was paid at, or null when it does not say. How it came about no longer matters then. */
export function amountPaid({ totals, currency }: Checkout): { total: number; currency: string } | null {
  const entries = z.array(TotalSchema).safeParse(totals);
  const [entry, ...others] = (entries.data ?? []).filter(({ type }) => type === "total");
  const known = CurrencySchema.safeParse(currency);
  return entry === undefined || others.length > 0 || entry.amount < 0 || !known.success ? null : { total: entry.amount, currency: known.data };
}

/** What the checkout holds right now. Throws UnreadableCheckout. */
export function observe(checkout: Checkout, origin: string): ObservedCheckout {
  const currency = CurrencySchema.safeParse(checkout.currency);
  const items = LinesSchema.safeParse(checkout.line_items);
  if (!currency.success) throw new UnreadableCheckout("has no currency");
  if (!items.success) throw new UnreadableCheckout("has no readable items");
  const lines = items.data.map(({ item, quantity }) => {
    const imageUrl = webUrl(item.image_url);
    return LineSchema.parse({ sku: item.id, title: plain(item.title, 200) || item.id, quantity, unitPrice: item.price, ...(imageUrl === null ? {} : { imageUrl }) });
  });
  // The owner pays on the store's own page or on Shop's page for it, so there is no other place that a payment could go to.
  return { merchantOrigin: origin, paymentOrigin: origin, lines, totals: readTotals(checkout.totals), currency: currency.data };
}

type Method = z.infer<typeof MethodSchema>;
const shippingOf = (checkout: Checkout): Method[] => (checkout.fulfillment?.methods ?? []).filter(({ type }) => type === "shipping");

/** The address that this delivery goes to, or null when the store does not say. */
const deliveryKey = ({ selected_destination_id: selected, destinations }: Method): string | null => (selected ? addressKey(destinations?.find(({ id }) => id === selected)) : null);

/** Stores list these as free shipping, which would make them the cheapest delivery. */
const PICKUP = /\bpick[\s-]?up\b|\bcollect(?:ion)?\b/i;

function cheapest(all: z.infer<typeof OptionSchema>[]): string | undefined {
  const delivered = all.filter(({ title = "" }) => !PICKUP.test(title));
  const options = delivered.length > 0 ? delivered : all;
  const price = (option: z.infer<typeof OptionSchema>): number => option.totals.find(({ type }) => type === "total")?.amount ?? Number.MAX_SAFE_INTEGER;
  return options.toSorted((a, b) => price(a) - price(b))[0]?.id;
}

/**
 * The document for the next `update_checkout`, or null when delivery needs nothing more. An update replaces
 * the whole checkout, so it starts from the store's copy. The store's own choice of delivery is kept, and so is
 * an address that is already right: sending it again makes stores drop the delivery options.
 */
export function nextUpdate(checkout: Checkout, destination: Destination): Record<string, unknown> | null {
  let changed = false;
  const wanted = addressKey(destination);
  const methods = (checkout.fulfillment?.methods ?? []).map((method) => {
    if (method.type !== "shipping") return method;
    if (wanted === null || deliveryKey(method) !== wanted) {
      changed = true;
      const listed = method.destinations?.find((candidate) => candidate.id !== undefined && addressKey(candidate) === wanted);
      if (wanted !== null && listed !== undefined) return { ...method, selected_destination_id: listed.id };
      const others = (method.destinations ?? []).filter(({ id }) => id !== destination.id);
      return { ...method, destinations: [...others, destination], selected_destination_id: destination.id };
    }
    const groups = method.groups?.map((group) => {
      if (group.selected_option_id || !group.options?.length) return group;
      changed = true;
      return { ...group, selected_option_id: cheapest(group.options) };
    });
    return { ...method, ...(groups === undefined ? {} : { groups }) };
  });
  if (!changed) return null;
  const { next: _next, signals: _signals, attribution: _attribution, ...rest } = checkout;
  return { ...rest, fulfillment: { ...checkout.fulfillment, methods } };
}

const isError = ({ type }: ShopMessage): boolean => type === "error";
/**
 * What the owner settles by paying in person, without a change to the total: their contact details, and whatever
 * Shop says about an agent that would spend their money, also that it cannot tell right now.
 */
const isSettledByPaying = ({ code = "" }: ShopMessage): boolean => code.startsWith("buyer_identity") || code.startsWith("payments_spend_permission");
/** Steps that only a person can take on the store's page. */
const isForOwner = (message: ShopMessage): boolean => message.severity === "requires_buyer_input" || message.severity === "requires_buyer_review" || isSettledByPaying(message);

/** Whether the owner has to answer something on the store's page before paying, which can still change the total. */
export function asksMore(checkout: Checkout): boolean {
  if (checkout.status === "ready_for_complete") return false;
  const open = checkout.messages.filter(isError);
  // A store that calls its checkout incomplete without saying what is missing will ask for it on its page.
  return open.length === 0 || open.some((message) => isForOwner(message) && !isSettledByPaying(message));
}

/** Whether anything goes to another address than the one with this key, or to one that the store does not show. */
export function deliversElsewhere(checkout: Checkout, key: string | null): boolean {
  return shippingOf(checkout).some((method) => key === null || deliveryKey(method) !== key);
}

const NOT_DELIVERED: Failure = { code: "MERCHANT_ERROR", message: "The store offers no delivery to your address for this item." };

const isOpen = ({ status }: Checkout): boolean => status === "incomplete" || status === "requires_escalation";
const problemOf = (checkout: Checkout): ShopMessage | undefined => checkout.messages.find((message) => isError(message) && !isForOwner(message));

/** What the store calls the first things that are in the way. For the log, so whatever does not look like a code stays out. */
export const problemCodes = (checkout: Checkout): string =>
  checkout.messages
    .filter(isError)
    .slice(0, 5)
    .map(({ code = "" }) => (/^[a-z][a-z0-9_.-]{0,79}$/i.test(code) ? code : "unnamed"))
    .join(", ");

/** Null for a code that BrowserNet does not know. */
function meaningOf({ code = "" }: ShopMessage): Failure | null {
  if (/^delivery_.*not_available|^no_delivery/.test(code)) return NOT_DELIVERED;
  if (/stock|sold_out|^(?:merchandise|product|variant|item|line_item).*(?:unavailable|not_available)/.test(code)) return { code: "OUT_OF_STOCK", message: "The store does not have this item in the quantity you want." };
  if (/^delivery_.*(required|invalid)$/.test(code)) return { code: "ACCOUNT_NOT_READY", message: "The store needs more than your saved Shop address has, such as a name or a phone number. Complete the address in Shop." };
  return null;
}

/** Whether something is in the way that BrowserNet does not know. The store may only have trouble for a moment. */
export function isUnexplained(checkout: Checkout): boolean {
  const problem = isOpen(checkout) ? problemOf(checkout) : undefined;
  return problem !== undefined && meaningOf(problem) === null;
}

/** Why the owner cannot be sent to this checkout, or null when they can. */
export function obstacle(checkout: Checkout): Failure | null {
  const { status } = checkout;
  if (status === "canceled") return { code: "QUOTE_EXPIRED", message: "The store has closed this checkout." };
  if (status === "ready_for_complete" || status === "completed" || status === "complete_in_progress") return null;
  if (!isOpen(checkout)) return { code: "PROTOCOL_ERROR", message: "The store's checkout is in a state that BrowserNet does not know." };

  const problem = problemOf(checkout);
  if (problem !== undefined) {
    const observed = plain(problem.content ?? "", 300);
    return { ...(meaningOf(problem) ?? { code: "MERCHANT_ERROR", message: "The store does not accept this order as it is." }), ...(observed === "" ? {} : { observed }) };
  }
  const undelivered = shippingOf(checkout).some(({ groups }) => !groups?.length || groups.some(({ selected_option_id }) => !selected_option_id));
  return undelivered ? NOT_DELIVERED : null;
}

/** Markdown shows these as they are only when they are escaped. */
const escapeMarkdown = (text: string): string => text.replace(/[\\`*_{}[\]()<>#+\-.!|~&]/g, "\\$&");

function notice({ content = "", content_type, url }: ShopMessage): string {
  const link = webUrl(url);
  return `${content_type === "markdown" ? content : escapeMarkdown(content)}${link === null ? "" : `\n\n[More information](${link})`}`;
}

const POLICY_NAMES: Readonly<Record<string, string>> = {
  refund_policy: "Refund policy",
  privacy_policy: "Privacy policy",
  terms_of_service: "Terms of service",
  shipping_policy: "Shipping policy",
};

/** Where the checkout itself says that it delivers to, which is what counts, and not where it was asked to. */
function shipToOf(checkout: Checkout): string | null {
  const addresses = shippingOf(checkout).flatMap(({ selected_destination_id, destinations }) => {
    const parsed = AddressSchema.safeParse(destinations?.find(({ id }) => id === selected_destination_id));
    return parsed.success ? describeAddress(parsed.data) : [];
  });
  return [...new Set(addresses)].join(" and ") || null;
}

/** Everything that the store wants its buyer to see before paying. */
export function reviewOf(checkout: Checkout, productUrl: string | null): Review {
  const warnings = checkout.messages.filter(({ type, content }) => type === "warning" && content?.trim());
  const summary = warnings.find(({ code }) => code === "checkout_summary")?.content;
  const chosen = shippingOf(checkout).flatMap(({ groups }) => (groups ?? []).flatMap((group) => group.options?.find(({ id }) => id === group.selected_option_id) ?? []));
  const entries = z.array(TotalSchema).catch([]).parse(checkout.totals);
  return {
    summary: summary ?? null,
    charges: entries.filter(({ type }) => type !== "subtotal" && type !== "total").map(({ type, amount, display_text }) => ({ label: plain(display_text ?? type, 120) || type, amount })),
    shipTo: shipToOf(checkout),
    delivery:
      chosen.length === 0
        ? null
        : {
            name: plain([...new Set(chosen.map(({ title }) => title ?? "Delivery"))].join(" + "), 200),
            detail: plain([...new Set(chosen.map(({ description }) => description?.plain ?? ""))].join(" "), 300),
          },
    notices: warnings.filter(({ code }) => code !== "checkout_summary").map(notice),
    policies: checkout.links.flatMap(({ type, title, url }) => {
      const link = webUrl(url);
      return link === null ? [] : [{ title: plain(title ?? "", 120) || (POLICY_NAMES[type] ?? "Store policy"), url: link }];
    }),
    productUrl,
  };
}

/** Shop runs the checkout of every store it lists, and sends an owner who is signed in to its own page for it. */
const SHOP_ORIGIN = "https://shop.app";
const isShopCheckout = (url: string): boolean => {
  const { origin, pathname } = new URL(url);
  return origin === SHOP_ORIGIN && /^\/checkouts\/./.test(pathname);
};

/** Where the owner pays, unchanged. Null when the address belongs to anybody but the store or Shop's checkout. */
export function paymentPage(checkout: Checkout, storeHosts: readonly string[]): string | null {
  const host = siteHost(checkout.continue_url);
  if (checkout.continue_url == null || host === null) return null;
  return storeHosts.includes(host) || isShopCheckout(checkout.continue_url) ? checkout.continue_url : null;
}
