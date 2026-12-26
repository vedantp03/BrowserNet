import { createHash } from "node:crypto";
import { z } from "zod";
import { FailureSchema, HandoffSchema } from "./failures.ts";
import { CurrencySchema, MinorUnitsSchema } from "./money.ts";
import { PurchaseStateSchema } from "./states.ts";

export const RouteKindSchema = z.enum(["ucp", "browser", "shop"]);
export type RouteKind = z.infer<typeof RouteKindSchema>;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DNS_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** An exact origin: HTTPS, or plain HTTP on loopback for the sandbox. No path, no wildcard. */
export const OriginSchema = z.string().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.origin !== value) return false;
  if (url.protocol === "https:") return DNS_NAME.test(url.hostname);
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}, "must be an exact https origin, or an http loopback origin");

/** Who enters the payment. For "owner", BrowserNet never holds a card: the owner pays on the merchant's own page. */
export const PayerSchema = z.enum(["browsernet", "owner"]);
export type Payer = z.infer<typeof PayerSchema>;

/**
 * Test merchants are registered by the operator, and nothing about them may come from page content or
 * agent input. Live merchants are found by their domain, so nothing about them is trusted with a card.
 */
const MerchantFieldsSchema = z.object({
  /** A short name, or the store's domain for a merchant that is found through a catalog. */
  id: z.string().regex(/^[a-z0-9](?:[a-z0-9-]|\.(?=[a-z0-9])){1,126}$/),
  name: z.string().min(1).max(120),
  origin: OriginSchema,
  /** The only origins allowed to receive card details for this merchant. Empty when the owner pays. */
  paymentOrigins: z.array(OriginSchema),
  /** Tried in this order at quote time. */
  routes: z.array(RouteKindSchema).min(1),
  /** Key of the browser checkout profile, required when `routes` includes "browser". */
  browserProfile: z.string().optional(),
  currency: CurrencySchema,
  /** Whether real money moves here. */
  mode: z.enum(["test", "live"]),
  payer: PayerSchema,
});
/** BrowserNet pays with test cards only, so where real money moves the owner pays, and no origin may receive a card. */
export const MerchantSchema = MerchantFieldsSchema.refine(
  ({ mode, payer, paymentOrigins }) => (payer === "owner" ? paymentOrigins.length === 0 : mode === "test" && paymentOrigins.length > 0),
  "the payer does not fit the merchant's mode and payment origins",
);
export type Merchant = z.infer<typeof MerchantSchema>;
/** What anybody who may shop here gets to know about a merchant. */
export const PublicMerchantSchema = MerchantFieldsSchema.pick({ id: true, name: true, currency: true, routes: true });

export const BuyerSchema = z.object({
  email: z.email(),
  firstName: z.string().min(1).max(80),
  lastName: z.string().min(1).max(80),
  phone: z.string().min(5).max(30).optional(),
  address: z.object({
    line1: z.string().min(1).max(120),
    line2: z.string().max(120).optional(),
    city: z.string().min(1).max(80),
    region: z.string().min(1).max(40),
    postalCode: z.string().min(2).max(16),
    country: z.string().regex(/^[A-Z]{2}$/),
  }),
});
export type Buyer = z.infer<typeof BuyerSchema>;

/** What an agent asks for. The agent never supplies prices, URLs, or payment details. */
export const PurchaseRequestSchema = z.strictObject({
  merchantId: MerchantSchema.shape.id,
  /**
   * The merchant's own ID for the exact variant, copied from the catalog as it was returned. Slashes only
   * occur in Shopify's kind of ID, because a route may put a SKU into an address.
   */
  sku: z.string().regex(/^(?:[A-Za-z0-9._-]{1,64}|gid:\/\/shopify\/[A-Za-z]{1,40}\/\d{1,20})$/),
  quantity: z.number().int().min(1).max(20),
  /** The most the agent believes the owner wants to pay, all in. The owner still approves the exact total. */
  maxTotal: MinorUnitsSchema.positive(),
  /** Shown to the owner next to the quote as the agent's own claim. */
  reason: z.string().min(1).max(500),
});
export type PurchaseRequest = z.infer<typeof PurchaseRequestSchema>;

export const LineSchema = z.object({
  sku: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  quantity: z.number().int().min(1),
  unitPrice: MinorUnitsSchema,
  imageUrl: z.url().optional(),
});
export type Line = z.infer<typeof LineSchema>;

export const TotalsSchema = z.object({
  subtotal: MinorUnitsSchema,
  shipping: MinorUnitsSchema,
  tax: MinorUnitsSchema,
  /** A positive number that is subtracted. */
  discount: MinorUnitsSchema,
  total: MinorUnitsSchema,
});
export type Totals = z.infer<typeof TotalsSchema>;

export function totalsAddUp(totals: Totals): boolean {
  return totals.subtotal + totals.shipping + totals.tax - totals.discount === totals.total;
}

export const QuoteSchema = z.object({
  merchantId: MerchantSchema.shape.id,
  merchantOrigin: OriginSchema,
  route: RouteKindSchema,
  lines: z.array(LineSchema).min(1),
  totals: TotalsSchema,
  currency: CurrencySchema,
  quotedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type Quote = z.infer<typeof QuoteSchema>;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256Canonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Identifies exactly what the owner approves. Timestamps are included so a re-quote needs a new approval. */
export function quoteHash(quote: Quote): string {
  return sha256Canonical(quote);
}

export const ApprovalSchema = z.object({
  id: z.string(),
  quoteHash: z.string().length(64),
  merchantId: MerchantSchema.shape.id,
  /** The exact total approved. Any other total, higher or lower, halts the checkout. */
  total: MinorUnitsSchema,
  currency: CurrencySchema,
  approvedBy: z.string(),
  approvedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type Approval = z.infer<typeof ApprovalSchema>;

/** What the merchant has said about sending the order. Nothing here is ever inferred from an order being confirmed. */
export const ShipmentSchema = z.object({
  status: z.enum(["shipped", "delayed", "out_for_delivery", "delivered", "problem"]),
  carrier: z.string().min(1).max(80).optional(),
  trackingNumber: z.string().min(1).max(80).optional(),
  trackingUrl: z.url().optional(),
});
export type Shipment = z.infer<typeof ShipmentSchema>;

export const OrderSchema = z.object({
  id: z.string().min(1).max(120),
  /** The number that the merchant shows its customers, such as #2042, when that is not the ID. */
  label: z.string().min(1).max(60).optional(),
  permalinkUrl: z.url(),
  status: z.enum(["placed", "cancelled"]),
  total: MinorUnitsSchema,
  currency: CurrencySchema,
  refunded: MinorUnitsSchema,
  /** The merchant's own words. Absent when it gave no reason. */
  cancelReason: z.string().min(1).max(300).optional(),
  /** Absent until the merchant says that something was sent. */
  shipment: ShipmentSchema.optional(),
  /** When it should arrive, in the words of whoever delivers or sells it. An estimate and never a promise. */
  arrival: z.string().min(1).max(200).optional(),
});
export type Order = z.infer<typeof OrderSchema>;

/** An order from the owner's own order history that may belong to a purchase. The merchant did not say that it does. */
export const OrderCandidateSchema = z.object({
  order: OrderSchema,
  placedAt: z.iso.datetime(),
  /** What was ordered, in the merchant's words. */
  items: z.string().max(300),
  /** Whether item, quantity, total and currency are all what the owner approved. */
  exact: z.boolean(),
});
export type OrderCandidate = z.infer<typeof OrderCandidateSchema>;

/** Something the owner should know before approving. It never blocks a purchase by itself. */
export const CautionSchema = z.discriminatedUnion("code", [
  /** The same item at the same merchant was bought, or is about to be. A second order may be a mistake, and can look like fraud to the merchant. */
  z.object({
    code: z.literal("SIMILAR_PURCHASE"),
    purchaseId: z.string(),
    agentId: z.string(),
    state: PurchaseStateSchema,
    at: z.iso.datetime(),
  }),
  /** How many of BrowserNet's recent orders this merchant cancelled after confirming them. */
  z.object({ code: z.literal("MERCHANT_CANCELS_ORDERS"), cancelled: z.number().int().min(1), orders: z.number().int().min(1) }),
  /** The merchant may ask for something on the payment page that BrowserNet cannot answer, so the total can still change there. */
  z.object({ code: z.literal("MERCHANT_ASKS_MORE") }),
  /** The merchant sells this item as used. */
  z.object({ code: z.literal("SECONDHAND") }),
  /** The store, the item and the price are real, but the payment is not: the store never gets an order. */
  z.object({ code: z.literal("PLAY_MONEY") }),
]);
export type Caution = z.infer<typeof CautionSchema>;

/**
 * What a live merchant wants its buyer to see before paying. It holds the owner's address, so it is for
 * the owner only: agents never get it, and it never goes into the audit log.
 */
export const ReviewSchema = z.object({
  /** The checkout in the platform's own words, as markdown. It has to be shown unchanged. */
  summary: z.string().min(1).max(8_000).nullable(),
  /** The merchant's own lines between the items and the total, with its labels. */
  charges: z.array(z.object({ label: z.string().min(1).max(120), amount: z.number().int() })).max(20),
  shipTo: z.string().min(1).max(400).nullable(),
  delivery: z.object({ name: z.string().min(1).max(200), detail: z.string().max(300) }).nullable(),
  /** Warnings and disclosures that the merchant requires the buyer to see. */
  notices: z.array(z.string().min(1).max(2_000)).max(20),
  /** Refund policy, terms and the like. */
  policies: z.array(z.object({ title: z.string().min(1).max(120), url: z.url() })).max(20),
  productUrl: z.url().nullable(),
});
export type Review = z.infer<typeof ReviewSchema>;

/** What the owner has to see to before a store can give a price. */
export const HoldSchema = z.object({
  /** A full sentence for the owner. Agents see it too, so it never holds the address. */
  message: z.string().min(1).max(500),
  /** When BrowserNet last began to find out. Whatever the owner did after this may have settled it. */
  since: z.iso.datetime(),
});
export type Hold = z.infer<typeof HoldSchema>;

/** What the store's catalog says about one of the item. There is no quote in it: delivery and taxes come on top. */
export const ListingSchema = z.object({ title: z.string().min(1).max(200), price: MinorUnitsSchema, currency: CurrencySchema });
export type Listing = z.infer<typeof ListingSchema>;

/** What speaks for a store, as BrowserNet found out itself. Not one word of it is the store's own. */
export const StoreRecordSchema = z.object({
  /** The host of the store's own website, without `www.`. */
  site: z.string().min(1).max(253),
  /** When the domain of that was registered. */
  since: z.iso.datetime(),
  /** Of what this store itself sells, of five. */
  ratings: z.object({ count: z.number().int().min(0), value: z.number().min(0).max(5) }),
});
export type StoreRecord = z.infer<typeof StoreRecordSchema>;

export const PurchaseSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  ownerId: z.string(),
  state: PurchaseStateSchema,
  request: PurchaseRequestSchema,
  merchantName: z.string(),
  payer: PayerSchema.default("browsernet"),
  /** Set while `on_hold`. */
  hold: HoldSchema.nullable().default(null),
  /** For naming the item where there is no quote. Null when the store has not named it. */
  listing: ListingSchema.nullable().default(null),
  /** Null where nobody checks stores, as in the practice shop. */
  store: StoreRecordSchema.nullable().default(null),
  quote: QuoteSchema.nullable(),
  /** Present once quoted. The owner sends it back when approving. */
  quoteHash: z.string().nullable(),
  approval: ApprovalSchema.nullable(),
  /** Where the owner approves the spend in their wallet, while that is pending. */
  walletApprovalUrl: z.url().nullable(),
  /** The most the wallet lets the merchant charge, when that is more than the approved total. Test wallets only. */
  walletMaxCharge: MinorUnitsSchema.nullable().default(null),
  card: z.object({ brand: z.string(), last4: z.string() }).nullable(),
  order: OrderSchema.nullable(),
  /** When the merchant last answered about this order. What `order` says is only known to be true at this moment. */
  orderCheckedAt: z.iso.datetime().nullable().default(null),
  /** Orders that the owner has to say yes to, because nothing proves that one of them is this purchase. Always empty for agents. */
  candidates: z.array(OrderCandidateSchema).max(10).default([]),
  /** When the owner first got the merchant's payment page. Before that, they cannot have paid for this purchase. */
  payableSince: z.iso.datetime().nullable().default(null),
  /** When that page was first seen to be gone. */
  payableUntil: z.iso.datetime().nullable().default(null),
  /** Set when quoted. */
  cautions: z.array(CautionSchema).default([]),
  /** Always null for agents. */
  review: ReviewSchema.nullable().default(null),
  failure: FailureSchema.nullable(),
  handoff: HandoffSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  submittedAt: z.iso.datetime().nullable(),
  settledAt: z.iso.datetime().nullable(),
});
export type Purchase = z.infer<typeof PurchaseSchema>;

/** Whether an order of this purchase is one that no store knows about. */
export const isPlayMoney = ({ cautions }: Pick<Purchase, "cautions">): boolean => cautions.some(({ code }) => code === "PLAY_MONEY");

/** Shop calls an order by the item's name when it does not know the number, and by the same field. */
export const isOrderNumber = (label: string): boolean => /^(?:order\s*)?#?\s?[\p{L}\d._/-]{1,30}$/iu.test(label) && /\d/.test(label);

/** The number that the store's customers know the order by, or null while there is none. Shop's own IDs say nothing to a person. */
export function orderNumberOf({ order, quote }: Pick<Purchase, "order" | "quote">): string | null {
  if (order === null) return null;
  if (quote?.route !== "shop") return order.label ?? order.id;
  return order.label !== undefined && isOrderNumber(order.label) ? order.label : null;
}

export const ReceiptSchema = z.object({
  purchaseId: z.string(),
  merchantId: z.string(),
  merchantName: z.string(),
  order: OrderSchema,
  lines: z.array(LineSchema),
  totals: TotalsSchema,
  currency: CurrencySchema,
  /** Null when no card paid, as with play money. */
  card: z.object({ brand: z.string(), last4: z.string() }).nullable(),
  isPlayMoney: z.boolean(),
  approvedBy: z.string(),
  approvedAt: z.iso.datetime(),
  confirmedAt: z.iso.datetime(),
  /** Head of this purchase's audit chain when the receipt was issued. */
  auditHead: z.string(),
});
export type Receipt = z.infer<typeof ReceiptSchema>;

export const AuditEventSchema = z.object({
  purchaseId: z.string(),
  seq: z.number().int().min(1),
  at: z.iso.datetime(),
  actor: z.enum(["agent", "owner", "system", "merchant", "wallet"]),
  /** Dotted name such as "state.quoted" or "policy.halted". */
  type: z.string().min(1).max(80),
  data: z.record(z.string(), z.unknown()),
  prevHash: z.string(),
  hash: z.string(),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const MetricsSchema = z.object({
  purchases: z.number().int(),
  byState: z.record(z.string(), z.number().int()),
  byFailure: z.record(z.string(), z.number().int()),
  /** Payments that BrowserNet submitted, plus the owner's own payments that led to an order. */
  submitted: z.number().int(),
  /** Confirmed, and not later cancelled, over everything that was submitted. Null when nothing was. */
  confirmedCompletionRate: z.number().nullable(),
  cancelRate: z.number().nullable(),
  unknownOutcomeRate: z.number().nullable(),
  /** Of the payments that BrowserNet submitted. How long owners take to pay says nothing about it. */
  medianApprovalToConfirmedMs: z.number().nullable(),
});
export type Metrics = z.infer<typeof MetricsSchema>;
