import { createHash } from "node:crypto";
import { z } from "zod";
import { FailureSchema, HandoffSchema } from "./failures.ts";
import { CurrencySchema, MinorUnitsSchema } from "./money.ts";
import { PurchaseStateSchema } from "./states.ts";

export const RouteKindSchema = z.enum(["ucp", "browser"]);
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

/** Registered by the operator. Nothing here may be derived from page content or agent input. */
export const MerchantSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  name: z.string().min(1).max(120),
  origin: OriginSchema,
  /** The only origins allowed to receive card details for this merchant. */
  paymentOrigins: z.array(OriginSchema).min(1),
  /** Tried in this order at quote time. */
  routes: z.array(RouteKindSchema).min(1),
  /** Key of the browser checkout profile, required when `routes` includes "browser". */
  browserProfile: z.string().optional(),
  currency: CurrencySchema,
  /** Only test merchants exist until sandbox completion has been measured. */
  mode: z.literal("test"),
});
export type Merchant = z.infer<typeof MerchantSchema>;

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
  sku: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  quantity: z.number().int().min(1).max(20),
  /** The most the agent believes the owner wants to pay, all in. The owner still approves the exact total. */
  maxTotal: MinorUnitsSchema.positive(),
  /** Shown to the owner next to the quote as the agent's own claim. */
  reason: z.string().min(1).max(500),
});
export type PurchaseRequest = z.infer<typeof PurchaseRequestSchema>;

export const LineSchema = z.object({
  sku: z.string().min(1).max(64),
  title: z.string().min(1).max(200),
  quantity: z.number().int().min(1),
  unitPrice: MinorUnitsSchema,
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
  status: z.enum(["shipped", "delivered", "problem"]),
  carrier: z.string().min(1).max(80).optional(),
  trackingNumber: z.string().min(1).max(80).optional(),
  trackingUrl: z.url().optional(),
});
export type Shipment = z.infer<typeof ShipmentSchema>;

export const OrderSchema = z.object({
  id: z.string().min(1).max(120),
  permalinkUrl: z.url(),
  status: z.enum(["placed", "cancelled"]),
  total: MinorUnitsSchema,
  currency: CurrencySchema,
  refunded: MinorUnitsSchema,
  /** The merchant's own words. Absent when it gave no reason. */
  cancelReason: z.string().min(1).max(300).optional(),
  /** Absent until the merchant says that something was sent. */
  shipment: ShipmentSchema.optional(),
});
export type Order = z.infer<typeof OrderSchema>;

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
]);
export type Caution = z.infer<typeof CautionSchema>;

export const PurchaseSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  ownerId: z.string(),
  state: PurchaseStateSchema,
  request: PurchaseRequestSchema,
  merchantName: z.string(),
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
  /** Set when quoted. */
  cautions: z.array(CautionSchema).default([]),
  failure: FailureSchema.nullable(),
  handoff: HandoffSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  submittedAt: z.iso.datetime().nullable(),
  settledAt: z.iso.datetime().nullable(),
});
export type Purchase = z.infer<typeof PurchaseSchema>;

export const ReceiptSchema = z.object({
  purchaseId: z.string(),
  merchantName: z.string(),
  order: OrderSchema,
  lines: z.array(LineSchema),
  totals: TotalsSchema,
  currency: CurrencySchema,
  card: z.object({ brand: z.string(), last4: z.string() }).nullable(),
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
  submitted: z.number().int(),
  /** Confirmed, and not later cancelled, over everything that was submitted. Null when nothing was. */
  confirmedCompletionRate: z.number().nullable(),
  cancelRate: z.number().nullable(),
  unknownOutcomeRate: z.number().nullable(),
  medianApprovalToConfirmedMs: z.number().nullable(),
});
export type Metrics = z.infer<typeof MetricsSchema>;
