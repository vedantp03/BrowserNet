import { formatMoney, type Failure, type FailureCode, type Handoff } from "@browsernet/contracts";
import type { LostReason } from "./http.ts";
import { merchantUrl, readGrandTotal } from "./mapping.ts";
import type { Checkout, Message } from "./wire.ts";

export type Problem = { kind: "failed"; failure: Failure } | { kind: "handoff"; handoff: Handoff };

/** Every sentence here is ours. Merchant text is never quoted, because it can echo a card or a token. */
const KNOWN_CODES = new Map<string, { code: FailureCode; message: string }>([
  ["out_of_stock", { code: "OUT_OF_STOCK", message: "The merchant says this item is out of stock." }],
  ["item_unavailable", { code: "OUT_OF_STOCK", message: "The merchant says this item can no longer be bought." }],
  ["payment_declined", { code: "PAYMENT_DECLINED", message: "The card was declined and no order was placed." }],
  ["payment_failed", { code: "PAYMENT_DECLINED", message: "The payment did not go through and no order was placed." }],
  ["login_required", { code: "LOGIN_REQUIRED", message: "The merchant requires a signed-in account for this item." }],
  ["verification_required", { code: "BOT_CHALLENGE", message: "The merchant asks for a human verification that BrowserNet does not attempt." }],
]);

export const errorsIn = (messages: Message[]): Message[] => messages.filter(({ type }) => type === "error");

/** Codes are free text on the wire. Anything that does not look like a short identifier is not repeated. */
export function safeCode(message: Message | undefined): string {
  const code = message?.code;
  return code !== undefined && /^[a-z][a-z_]{0,47}$/.test(code) ? code : "unspecified";
}

export function failed(code: FailureCode, message: string, extra: Omit<Failure, "code" | "message"> = {}): { kind: "failed"; failure: Failure } {
  return { kind: "failed", failure: { code, message, ...extra } };
}

interface Money {
  total: number;
  currency: string;
}

function totalMismatch(expected: Money, observed: Money | null, continueUrl: { continueUrl?: string }) {
  return failed("TOTAL_MISMATCH", "The merchant changed the total, so no order was placed.", {
    expected: formatMoney(expected.total, expected.currency),
    ...(observed === null ? {} : { observed: formatMoney(observed.total, observed.currency) }),
    ...continueUrl,
  });
}

function knownProblem(messages: Message[], continueUrl: { continueUrl?: string }) {
  for (const { code } of errorsIn(messages)) {
    const known = code === undefined ? undefined : KNOWN_CODES.get(code);
    if (known) return failed(known.code, known.message, continueUrl);
  }
  return null;
}

/** For `ucp.status: "error"`, where no checkout exists. Null when the codes say nothing we understand. */
export function problemWithoutCheckout(messages: Message[], rawContinueUrl: string | null, merchantOrigin: string): Problem | null {
  const url = merchantUrl(rawContinueUrl, merchantOrigin);
  return knownProblem(messages, url === null ? {} : { continueUrl: url });
}

/**
 * Explains why a checkout has no order and cannot be paid. Null when the checkout itself reports nothing
 * wrong, which is always so for `complete_in_progress` and `completed`.
 */
export function problemWithCheckout(
  checkout: Checkout,
  options: { merchantOrigin: string; expected: Money | null; submitted: boolean },
): Problem | null {
  const { status, messages } = checkout;
  if (status === "completed" || status === "complete_in_progress") return null;
  const errors = errorsIn(messages);
  const url = merchantUrl(checkout.continue_url, options.merchantOrigin);
  const continueUrl = url === null ? {} : { continueUrl: url };

  if (status === "requires_escalation" && errors.some(({ code }) => code === "authentication_required")) {
    const message = "The card issuer wants the owner to confirm this payment. No order exists until that is done.";
    return { kind: "handoff", handoff: { reason: "THREE_DS_REQUIRED", message, ...continueUrl } };
  }
  const known = knownProblem(messages, continueUrl);
  if (known) return known;

  if (status === "canceled") {
    return options.submitted
      ? failed("NO_ORDER_FOUND", "The merchant canceled this checkout and placed no order.")
      : failed("QUOTE_EXPIRED", "The merchant's checkout expired before payment.");
  }
  if (!options.submitted && messages.some(({ type, presentation }) => type === "warning" && presentation === "disclosure")) {
    // UCP forbids going on when a disclosure cannot be shown next to its item, and a quote has no place for one.
    const message = "The merchant requires a notice to be shown with this item, which only its own site can do.";
    return url === null ? failed("MERCHANT_ERROR", message) : { kind: "handoff", handoff: { reason: "BUYER_INPUT_REQUIRED", message, ...continueUrl } };
  }
  if (status === "requires_escalation") {
    // After a submission the merchant can still settle this with the owner by other means, so it stays open.
    if (url !== null || options.submitted) {
      const message = "The merchant needs the owner to finish this checkout on its own site.";
      return { kind: "handoff", handoff: { reason: "BUYER_INPUT_REQUIRED", message, ...continueUrl } };
    }
    return failed("MERCHANT_ERROR", `The merchant needs input that BrowserNet cannot give (${safeCode(errors[0])}).`);
  }

  const observed = readGrandTotal(checkout);
  const { expected } = options;
  if (expected !== null) {
    const changed = observed !== null && (observed.total !== expected.total || observed.currency !== expected.currency);
    // A payable checkout with another total is for core to judge. Here it counts only with an error or when not payable.
    if (changed && (status === "incomplete" || errors.length > 0)) return totalMismatch(expected, observed, continueUrl);
    if (errors.some(({ code }) => code === "total_changed")) return totalMismatch(expected, observed, continueUrl);
  }
  if (errors.length === 0) return null;
  return failed("MERCHANT_ERROR", `The merchant reported a problem with this checkout (${safeCode(errors[0])}).`, continueUrl);
}

export function problemFromRefusal(status: number, messages: Message[]): { kind: "failed"; failure: Failure } {
  const known = knownProblem(messages, {});
  if (known) return known;
  if (status === 403) return failed("AGENT_REFUSED", "The merchant refuses requests from shopping agents.");
  if (status === 401) return failed("LOGIN_REQUIRED", "The merchant requires a signed-in account for this checkout.");
  if (status === 402) return failed("PAYMENT_DECLINED", "The merchant did not accept the payment and placed no order.");
  if (status === 404 || status === 410) return failed("QUOTE_EXPIRED", "The merchant no longer has this checkout.");
  return failed("MERCHANT_ERROR", `The merchant rejected the request with HTTP status ${status}.`);
}

/** Before anything was submitted, a lost response only means that this attempt is over. */
export function problemFromLoss(reason: LostReason, signal: AbortSignal): { kind: "failed"; failure: Failure } {
  switch (reason) {
    case "aborted": {
      const timedOut = signal.reason instanceof Error && signal.reason.name === "TimeoutError";
      return timedOut
        ? failed("CHECKOUT_TIMEOUT", "The checkout took too long and was stopped before payment.")
        : failed("CHECKOUT_INTERRUPTED", "The checkout was stopped before payment.");
    }
    case "timeout":
      return failed("MERCHANT_ERROR", "The merchant did not answer in time. Nothing was paid.");
    case "network":
    case "server_error":
      return failed("MERCHANT_ERROR", "The merchant's checkout service is not working. Nothing was paid.");
    case "redirect":
    case "content_type":
    case "too_large":
    case "malformed":
      return failed("PROTOCOL_ERROR", "The merchant's checkout service gave an answer that BrowserNet cannot read. Nothing was paid.");
  }
}
