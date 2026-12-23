import { z } from "zod";

export const PURCHASE_STATES = [
  "draft",
  "on_hold",
  "quoted",
  "awaiting_approval",
  "approved",
  "paying",
  "submitted",
  "confirmed",
  "cancelled",
  "handed_off",
  "failed",
  "abandoned",
] as const;
export const PurchaseStateSchema = z.enum(PURCHASE_STATES);
export type PurchaseState = z.infer<typeof PurchaseStateSchema>;

/**
 * The whole lifecycle. Two edges carry the safety argument:
 *
 * - `paying -> submitted` is persisted before the irreversible click or request. A crash in `paying`
 *   therefore proves nothing was sent, and a crash in `submitted` means "look, never resend".
 * - `submitted -> failed` needs a conclusive answer from the merchant. Silence is not an answer;
 *   an unresolved submission goes to `handed_off` with OUTCOME_UNKNOWN.
 *
 * `on_hold` is a draft that no store can price before the owner has seen to their account. It goes back to
 * `draft` when they have.
 *
 * `abandoned` can still turn into an order, but only where the owner pays: they may have paid at the
 * merchant right before they called the purchase off here.
 */
export const TRANSITIONS: Readonly<Record<PurchaseState, readonly PurchaseState[]>> = {
  draft: ["quoted", "on_hold", "failed", "abandoned"],
  on_hold: ["draft", "failed", "abandoned"],
  quoted: ["awaiting_approval", "failed", "abandoned"],
  awaiting_approval: ["approved", "failed", "abandoned"],
  approved: ["paying", "failed", "abandoned"],
  paying: ["submitted", "handed_off", "failed"],
  submitted: ["confirmed", "cancelled", "handed_off", "failed"],
  handed_off: ["confirmed", "cancelled", "failed", "abandoned"],
  confirmed: ["cancelled"],
  cancelled: [],
  failed: [],
  abandoned: ["confirmed", "cancelled"],
};

export function canTransition(from: PurchaseState, to: PurchaseState): boolean {
  return TRANSITIONS[from].includes(to);
}

/** No transition leaves these states. `confirmed` and `abandoned` are settled but not terminal: only the merchant can still change them. */
export function isTerminal(state: PurchaseState): boolean {
  return TRANSITIONS[state].length === 0;
}

/** States in which nothing more happens without the owner or a merchant-side change. */
export function isSettled(state: PurchaseState): boolean {
  return isTerminal(state) || state === "confirmed" || state === "handed_off" || state === "abandoned";
}

/** The owner or agent can still call the purchase off with certainty that no payment was sent. */
export function isCancellable(state: PurchaseState): boolean {
  return state === "draft" || state === "on_hold" || state === "quoted" || state === "awaiting_approval" || state === "approved";
}
