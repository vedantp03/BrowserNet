import { z } from "zod";

export const FAILURE_CODES = [
  "TOTAL_MISMATCH",
  "ITEM_MISMATCH",
  /** The total is the same, but the address, the delivery or what the merchant wants the buyer to know is not. */
  "TERMS_CHANGED",
  "OVER_CAP",
  "MERCHANT_NOT_ALLOWED",
  /** BrowserNet looked at the store itself and does not trust it. Nobody can allow it for one purchase. */
  "STORE_NOT_TRUSTED",
  "PAYMENT_ORIGIN_NOT_ALLOWED",
  "AGENT_REFUSED",
  "LOGIN_REQUIRED",
  "BOT_CHALLENGE",
  "OUT_OF_STOCK",
  "PAYMENT_DECLINED",
  "QUOTE_EXPIRED",
  "APPROVAL_EXPIRED",
  "WALLET_DENIED",
  "WALLET_UNAVAILABLE",
  "CHECKOUT_TIMEOUT",
  "CHECKOUT_INTERRUPTED",
  "CHECKOUT_UI_CHANGED",
  "MERCHANT_ERROR",
  "PROTOCOL_ERROR",
  "NO_ORDER_FOUND",
  /** The owner's store account is not connected, or has no address to deliver to. */
  "ACCOUNT_NOT_READY",
  "INTERNAL",
] as const;
export const FailureCodeSchema = z.enum(FAILURE_CODES);
export type FailureCode = z.infer<typeof FailureCodeSchema>;

export const FailureSchema = z.object({
  code: FailureCodeSchema,
  /** One plain sentence an owner can read. Never contains card data or page HTML. */
  message: z.string().min(1).max(500),
  /** What was expected and what was seen, for mismatches. */
  expected: z.string().max(300).optional(),
  observed: z.string().max(300).optional(),
  /** Where the owner can carry on by hand, when the merchant offers that. */
  continueUrl: z.url().optional(),
});
export type Failure = z.infer<typeof FailureSchema>;

export const HANDOFF_REASONS = [
  /** Everything is checked, and the owner pays on the merchant's own page. */
  "OWNER_PAYMENT",
  /** The page where the owner could pay is gone, and no order is known. Only the owner can say whether they paid. */
  "CHECKOUT_OVER",
  /** The issuer wants the owner to authenticate. */
  "THREE_DS_REQUIRED",
  /** The merchant wants the buyer to finish in its own UI (UCP requires_escalation). */
  "BUYER_INPUT_REQUIRED",
  /** Payment was submitted and the merchant never gave a conclusive answer. */
  "OUTCOME_UNKNOWN",
] as const;
export const HandoffReasonSchema = z.enum(HANDOFF_REASONS);
export type HandoffReason = z.infer<typeof HandoffReasonSchema>;

export const HandoffSchema = z.object({
  reason: HandoffReasonSchema,
  message: z.string().min(1).max(500),
  continueUrl: z.url().optional(),
});
export type Handoff = z.infer<typeof HandoffSchema>;

/**
 * Stops a checkout for a known reason. Core throws it from the execute hooks when a policy check
 * fails, and route adapters must let it propagate instead of catching it and carrying on.
 */
export class CheckoutHalt extends Error {
  readonly failure: Failure;

  constructor(failure: Failure) {
    super(failure.message);
    this.name = "CheckoutHalt";
    this.failure = failure;
  }
}
