import { type AuditEvent, FailureCodeSchema, HandoffReasonSchema, type PurchaseState, PurchaseStateSchema } from "@browsernet/contracts";
import { FAILURE_COPY, HANDOFF_COPY } from "./copy.ts";
import { plainText } from "./text.ts";

export interface TimelineEntry {
  seq: number;
  at: string;
  text: string;
  detail: string | null;
}

export const ACTOR_COPY: Readonly<Record<AuditEvent["actor"], string>> = {
  agent: "the agent",
  owner: "you",
  system: "BrowserNet",
  merchant: "the merchant",
  wallet: "the wallet",
};

export const STATE_EVENT_COPY: Readonly<Record<PurchaseState, string>> = {
  draft: "The agent asked for this purchase.",
  on_hold: "The purchase had to wait for your Shop account.",
  quoted: "The merchant gave a quote.",
  awaiting_approval: "BrowserNet asked you to approve the quote.",
  approved: "You approved the exact total.",
  paying: "BrowserNet went to the checkout.",
  submitted: "BrowserNet submitted the payment. From here it only checks the result, and never pays again.",
  confirmed: "The merchant confirmed the order.",
  cancelled: "The merchant cancelled the order.",
  handed_off: "BrowserNet handed the next step to you.",
  failed: "BrowserNet stopped the purchase.",
  abandoned: "The purchase was called off.",
};

const WHO_CALLED_IT_OFF: Partial<Record<AuditEvent["actor"], string>> = {
  owner: "You declined the purchase.",
  agent: "The agent called the purchase off.",
  merchant: "The store closed the checkout, and no order showed up.",
};

/** Events other than state changes that core and the checkout routes are known to record. */
const EVENT_COPY: Readonly<Record<string, string>> = {
  "policy.handoff_confirmed": "The store's live checkout matched your approval.",
  "policy.halted": "The live checkout did not match your approval, so BrowserNet stopped it.",
  "policy.order_total_mismatch": "The merchant's order has a different total from the one you approved.",
  "policy.unexpected_order": "The merchant now shows a different order number for this purchase. Ask the merchant about it.",
  "policy.order_claimed_twice": "The store names the same order for two of your purchases. Ask the store about it.",
  "policy.spend_mismatch": "The wallet offered a different amount from the one you approved.",
  "quote.route_missing": "One way to check out is not set up here, so BrowserNet tried the next one.",
  "quote.route_unsupported": "The merchant does not offer one way to check out, so BrowserNet tried the next one.",
  "wallet.error": "The wallet reported a problem.",
  "wallet.spend_cancelled": "The wallet cancelled the unused card.",
  "wallet.cancel_failed": "The wallet did not confirm that the unused card is cancelled.",
  "order.candidates": "BrowserNet looked for orders that could be this purchase.",
  "order.number": "The store gave the order its number.",
  "order.refunded": "The merchant recorded a refund.",
  "order.shipped": "The merchant says the order was sent.",
  "order.delayed": "The merchant says the order is delayed.",
  "order.out_for_delivery": "The merchant says the order is out for delivery.",
  "order.delivered": "The merchant says the order was delivered.",
  "order.delivery_problem": "The merchant reports a problem with the delivery.",
  "order.arrival_estimate": "Shop gave an estimate of when the order arrives.",
  "order.arrival_estimate_over": "Shop no longer gives an estimate of when the order arrives.",
  "order.cancel_reason": "The merchant gave a reason for cancelling.",
  "handoff.updated": "What the merchant needs from you changed.",
  "reconcile.unsettled": "BrowserNet asked the merchant about the order and got no clear answer yet.",
  "payment.authorized": "The live checkout matched your approval, so the wallet released the card.",
  "payment.outcome_uncertain": "The merchant's answer was unclear, so BrowserNet started looking for an order.",
  "adapter.error": "A checkout step failed inside BrowserNet.",
  "adapter.contract_violation": "A checkout step reported something it was not allowed to do, so BrowserNet did not trust it.",
  "security.card_data_rejected": "Something that looked like a card number was kept out of this record.",
  "route.notes_truncated": "There were too many checkout steps to record them all.",
  "route.shop.checkout_opened": "BrowserNet opened a checkout at the store.",
  "route.shop.checkout_updated": "BrowserNet filled in the delivery.",
  "route.shop.store_unknown": "Shop did not say what the store calls itself, so its technical name is shown.",
  "route.ucp.card_tokenized": "The payment site exchanged the card for a single-use token.",
  "route.ucp.merchant_warnings": "The merchant sent a notice with the checkout.",
  "route.ucp.recovering": "The merchant's answer was lost, so BrowserNet checked what had happened.",
  "route.ucp.order_lookup_failed": "BrowserNet could not look up the order.",
  "route.ucp.complete_replayed": "BrowserNet repeated the identical request, which the merchant must treat as the same payment.",
  "route.browser.step": "BrowserNet moved to the next checkout step.",
  "route.browser.card_entered": "BrowserNet filled in the card on the payment form.",
  "route.browser.pay_clicked": "BrowserNet clicked the pay button once.",
  "route.browser.order_page_unreadable": "The merchant's order page could not be read.",
  "route.browser.request_blocked": "BrowserNet blocked the checkout page from contacting a site that is not registered.",
  "route.browser.overlay_closed": "BrowserNet closed a pop-up on the merchant's page.",
};

/** The wallet reports the same request again when its status changes. */
const SPEND_COPY: Readonly<Record<string, string>> = {
  pending: "BrowserNet asked your wallet for a card for this total.",
  approved: "Your wallet agreed to this total.",
};

/** What the same events mean when the payment is only played. */
const PLAY_COPY: Readonly<Record<string, string>> = {
  "wallet.spend_requested": "BrowserNet set aside play money for this total.",
  "payment.authorized": "The store's live checkout matched your approval.",
  "state.submitted": "BrowserNet stopped before the payment and used play money instead.",
  "state.confirmed": "BrowserNet finished the purchase with play money. The store has no order.",
};

/** "policy.something_new" becomes "Policy: something new", so an event without a sentence is still readable. */
export function humanizeEventType(type: string): string {
  const [area = "", ...rest] = plainText(type, 80).split(".");
  const words = (part: string) => part.replace(/[_-]+/g, " ").trim();
  const head = words(area);
  const title = head.charAt(0).toUpperCase() + head.slice(1);
  return rest.length === 0 ? title : `${title}: ${rest.map(words).join(", ")}`;
}

/** What the record of a purchase does not say itself. */
export interface TimelineOf {
  /** Paid with play money. */
  isPlay?: boolean;
  /** The owner asked for it themselves, in a text. */
  isByText?: boolean;
}

function describe(event: AuditEvent, approved: boolean, { isPlay = false, isByText = false }: TimelineOf): string | null {
  if (isPlay && Object.hasOwn(PLAY_COPY, event.type)) return PLAY_COPY[event.type] ?? null;
  if (event.type === "wallet.spend_requested") return SPEND_COPY[String(event.data.status)] ?? "The wallet answered BrowserNet's request for a card.";
  if (!event.type.startsWith("state.")) return Object.hasOwn(EVENT_COPY, event.type) ? (EVENT_COPY[event.type] ?? null) : null;
  const state = PurchaseStateSchema.safeParse(event.type.slice("state.".length));
  if (!state.success) return null;
  if (state.data === "confirmed" && event.actor === "owner") return "You said which order this is.";
  if (state.data === "draft" && event.data.from === "on_hold") return event.actor === "owner" ? "You had BrowserNet try again." : "Your Shop account was ready, so BrowserNet tried again.";
  if (state.data === "draft" && isByText) return "You asked for this by text.";
  if (state.data === "abandoned" && event.actor === "owner" && approved) return "You called the purchase off.";
  return (state.data === "abandoned" && WHO_CALLED_IT_OFF[event.actor]) || STATE_EVENT_COPY[state.data];
}

/** Why it stopped, for the events that carry a reason. */
function detail({ type, data }: AuditEvent): string | null {
  if (type === "state.failed") {
    const code = FailureCodeSchema.safeParse(data.code);
    return code.success ? FAILURE_COPY[code.data].title : null;
  }
  if (type === "state.handed_off" || type === "handoff.updated") {
    const reason = HandoffReasonSchema.safeParse(data.reason);
    return reason.success ? HANDOFF_COPY[reason.data].title : null;
  }
  return null;
}

export function toTimeline(events: readonly AuditEvent[], of: TimelineOf = {}): TimelineEntry[] {
  const approved = events.some(({ type }) => type === "state.approved");
  return [...events]
    .sort((a, b) => a.seq - b.seq)
    .map((event) => {
      const known = describe(event, approved, of);
      return {
        seq: event.seq,
        at: event.at,
        text: known ?? humanizeEventType(event.type),
        detail: known === null ? `Recorded by ${ACTOR_COPY[event.actor]}` : detail(event),
      };
    });
}
