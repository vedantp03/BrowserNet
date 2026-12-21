import {
  FailureSchema,
  HandoffSchema,
  LineSchema,
  OrderSchema,
  ShipmentSchema,
  type Failure,
  type FailureCode,
  type Handoff,
  type Merchant,
  type Order,
  type Purchase,
  type Shipment,
} from "@browsernet/contracts";
import { z } from "zod";
import type { NewEvent } from "./audit.ts";
import type { Change } from "./store.ts";
import { cleanText, cleanUrl, hasThisCard, maskCardNumbers, plainText } from "./text.ts";

/** Failure codes that describe what BrowserNet could not see. After a submit they answer nothing. */
const NOT_A_MERCHANT_ANSWER: ReadonlySet<FailureCode> = new Set([
  "CHECKOUT_TIMEOUT",
  "CHECKOUT_INTERRUPTED",
  "CHECKOUT_UI_CHANGED",
  "PROTOCOL_ERROR",
  "INTERNAL",
]);

export function isMerchantAnswer(failure: Failure): boolean {
  return !NOT_A_MERCHANT_ANSWER.has(failure.code);
}

function last4Of(purchase: Purchase): string | null {
  return purchase.card?.last4 ?? null;
}

const LooseFailureSchema = FailureSchema.extend({
  message: z.string(),
  expected: z.string().optional(),
  observed: z.string().optional(),
  continueUrl: z.string().optional(),
});

/** A failure from an adapter with all its text made safe. Malformed ones become INTERNAL. */
export function cleanFailure(failure: Failure, purchase: Purchase): Failure {
  const parsed = LooseFailureSchema.safeParse(failure);
  if (!parsed.success) return { code: "INTERNAL", message: "The checkout adapter reported a failure that could not be read." };
  const { code, message, expected, observed, continueUrl } = parsed.data;
  const url = continueUrl === undefined ? null : cleanUrl(continueUrl, last4Of(purchase));
  return {
    code,
    message: cleanText(message, 500) || "The merchant gave no reason.",
    ...(expected === undefined ? {} : { expected: cleanText(expected, 300) }),
    ...(observed === undefined ? {} : { observed: cleanText(observed, 300) }),
    ...(url === null ? {} : { continueUrl: url }),
  };
}

export function failed(failure: Failure, extra: Omit<Change, "to" | "fields" | "data"> = {}): Change {
  const { code, message, expected, observed } = failure;
  // The URL stays out of the audit log; the purchase has it.
  return { ...extra, to: "failed", fields: { failure }, data: { code, message, expected, observed } };
}

const LooseHandoffSchema = HandoffSchema.extend({ message: z.string(), continueUrl: z.string().optional() });

export function cleanHandoff(handoff: Handoff, purchase: Purchase): Handoff {
  const parsed = LooseHandoffSchema.safeParse(handoff);
  if (!parsed.success) return { reason: "OUTCOME_UNKNOWN", message: "The merchant wants the owner to continue, but its answer could not be read." };
  const { reason, message, continueUrl } = parsed.data;
  const url = continueUrl === undefined ? null : cleanUrl(continueUrl, last4Of(purchase));
  return { reason, message: cleanText(message, 500) || "The owner has to continue at the merchant.", ...(url === null ? {} : { continueUrl: url }) };
}

export function handedOff(handoff: Handoff, extra: Omit<Change, "to" | "fields" | "data"> = {}): Change {
  return { ...extra, to: "handed_off", fields: { handoff }, data: { reason: handoff.reason, message: handoff.message } };
}

/**
 * Twelve digits at most. Larger amounts are nonsense, and one of them could pass for a card number,
 * which the store refuses. A merchant could then keep a purchase from ever being settled.
 */
export const PlausibleMoneySchema = z.number().int().min(0).max(999_999_999_999);

const LooseOrderSchema = OrderSchema.extend({
  id: z.string(),
  permalinkUrl: z.string(),
  total: PlausibleMoneySchema,
  refunded: PlausibleMoneySchema,
  // Details that cannot be read must not hide the order, and above all not its cancellation.
  cancelReason: z.string().optional().catch(undefined),
  shipment: ShipmentSchema.extend({ carrier: z.string().optional(), trackingNumber: z.string().optional(), trackingUrl: z.string().optional() })
    .optional()
    .catch(undefined),
});

function cleanShipment({ status, carrier, trackingNumber, trackingUrl }: z.infer<typeof LooseOrderSchema>["shipment"] & object, last4: string | null): Shipment {
  const name = carrier === undefined ? "" : cleanText(carrier, 80);
  // Like an order number, a tracking number can pass the Luhn check by chance.
  const text = plainText(trackingNumber ?? "").slice(0, 80);
  const number = hasThisCard(text, last4) ? "" : text;
  const url = trackingUrl === undefined ? null : cleanUrl(trackingUrl, last4);
  return { status, ...(name === "" ? {} : { carrier: name }), ...(number === "" ? {} : { trackingNumber: number }), ...(url === null ? {} : { trackingUrl: url }) };
}

/**
 * An order as it will be stored, or null when it cannot be one. A long order number can pass the Luhn
 * check by chance, so it is kept unless it ends like the card in use.
 */
export function cleanOrder(order: Order, purchase: Purchase, merchant: Merchant): Order | null {
  const parsed = LooseOrderSchema.safeParse(order);
  if (!parsed.success) return null;
  const last4 = last4Of(purchase);
  const text = plainText(parsed.data.id).slice(0, 120);
  const id = hasThisCard(text, last4) ? maskCardNumbers(text) : text;
  if (id === "") return null;
  const { cancelReason, shipment, ...rest } = parsed.data;
  const reason = cancelReason === undefined ? "" : cleanText(cancelReason, 300);
  return {
    ...rest,
    id,
    permalinkUrl: cleanUrl(rest.permalinkUrl, last4) ?? merchant.origin,
    ...(rest.status !== "cancelled" || reason === "" ? {} : { cancelReason: reason }),
    ...(shipment === undefined ? {} : { shipment: cleanShipment(shipment, last4) }),
  };
}

/** Records a cleaned order. An order that differs from the approval is still an order, and is flagged. */
export function ordered(order: Order, purchase: Purchase, source: "execute" | "inspect"): Change {
  const { approval } = purchase;
  const mismatch: NewEvent[] =
    approval !== null && (order.total !== approval.total || order.currency !== approval.currency)
      ? [
          {
            actor: "system",
            type: "policy.order_total_mismatch",
            data: { approvedTotal: approval.total, approvedCurrency: approval.currency, orderTotal: order.total, orderCurrency: order.currency },
          },
        ]
      : [];
  return {
    to: order.status === "cancelled" ? "cancelled" : "confirmed",
    actor: "merchant",
    fields: { order },
    data: { orderId: maskCardNumbers(order.id), total: order.total, currency: order.currency, refunded: order.refunded, reason: order.cancelReason, source },
    events: mismatch,
  };
}

export const ObservedCheckoutSchema = z.object({
  merchantOrigin: z.string().max(300),
  paymentOrigin: z.string().max(300),
  lines: z.array(LineSchema.extend({ title: z.string() })).max(100),
  totals: z.object({
    subtotal: z.number().int(),
    shipping: z.number().int(),
    tax: z.number().int(),
    discount: z.number().int(),
    total: z.number().int(),
  }),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
