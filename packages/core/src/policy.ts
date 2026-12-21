import {
  formatMoney,
  quoteHash,
  totalsAddUp,
  type Approval,
  type Failure,
  type FailureCode,
  type Line,
  type Merchant,
  type ObservedCheckout,
  type PurchaseRequest,
  type Quote,
  type RouteKind,
} from "@browsernet/contracts";

export interface OwnerPolicy {
  /** The most one purchase may cost, in minor units of `currency`. */
  perPurchaseCap: number;
  /** The most that may be approved in any 24 hours, in minor units of `currency`. */
  dailyCap: number;
  currency: string;
  /** Merchant IDs the owner allows. */
  allowedMerchants: string[];
}

export const DAY_MS = 24 * 60 * 60_000;

function failure(code: FailureCode, message: string, expected?: string, observed?: string): Failure {
  return {
    code,
    message,
    ...(expected === undefined ? {} : { expected: expected.slice(0, 300) }),
    ...(observed === undefined ? {} : { observed: observed.slice(0, 300) }),
  };
}

function describeLines(lines: Line[], currency: string): string {
  return lines.map((line) => `${line.quantity} x ${line.sku} at ${formatMoney(line.unitPrice, currency)}`).join(", ");
}

function sameLines(a: Line[], b: Line[]): boolean {
  const key = (lines: Line[]): string => JSON.stringify(lines.map((l) => [l.sku, l.quantity, l.unitPrice]).sort((x, y) => (String(x) < String(y) ? -1 : 1)));
  return key(a) === key(b);
}

export function overCap(total: number, spentToday: number, policy: OwnerPolicy): Failure | null {
  if (total > policy.perPurchaseCap) {
    return failure(
      "OVER_CAP",
      "The total is above the owner's limit for one purchase.",
      `at most ${formatMoney(policy.perPurchaseCap, policy.currency)}`,
      formatMoney(total, policy.currency),
    );
  }
  if (spentToday + total > policy.dailyCap) {
    return failure(
      "OVER_CAP",
      "This purchase would take the last 24 hours of spending above the owner's daily limit.",
      `at most ${formatMoney(policy.dailyCap, policy.currency)}`,
      `${formatMoney(spentToday, policy.currency)} already approved, plus ${formatMoney(total, policy.currency)}`,
    );
  }
  return null;
}

export interface QuoteCheck {
  quote: Quote;
  route: RouteKind;
  request: PurchaseRequest;
  merchant: Merchant;
  policy: OwnerPolicy;
  spentToday: number;
}

/** Null when the owner may be asked to approve this quote. */
export function checkQuote({ quote, route, request, merchant, policy, spentToday }: QuoteCheck): Failure | null {
  if (quote.merchantId !== merchant.id || quote.merchantOrigin !== merchant.origin) {
    return failure("MERCHANT_NOT_ALLOWED", "The quote came from a different merchant than the one requested.", merchant.origin, quote.merchantOrigin);
  }
  if (quote.route !== route) {
    return failure("PROTOCOL_ERROR", "The quote names a different checkout route than the one that produced it.", route, quote.route);
  }
  if (quote.currency !== merchant.currency || quote.currency !== policy.currency) {
    return failure("TOTAL_MISMATCH", "The merchant quoted in a currency the owner did not allow.", policy.currency, quote.currency);
  }
  const [line, ...others] = quote.lines;
  if (line === undefined || others.length > 0 || line.sku !== request.sku || line.quantity !== request.quantity) {
    return failure(
      "ITEM_MISMATCH",
      "The merchant's checkout does not hold exactly the item and quantity that were requested.",
      `${request.quantity} x ${request.sku}`,
      describeLines(quote.lines, quote.currency),
    );
  }
  if (!totalsAddUp(quote.totals)) {
    const { subtotal, shipping, tax, discount, total } = quote.totals;
    return failure(
      "TOTAL_MISMATCH",
      "The merchant's subtotal, shipping, tax and discount do not add up to its total.",
      formatMoney(subtotal + shipping + tax - discount, quote.currency),
      formatMoney(total, quote.currency),
    );
  }
  if (quote.totals.total > request.maxTotal) {
    return failure(
      "OVER_CAP",
      "The total is above the most the agent said the owner would pay.",
      `at most ${formatMoney(request.maxTotal, quote.currency)}`,
      formatMoney(quote.totals.total, quote.currency),
    );
  }
  return overCap(quote.totals.total, spentToday, policy);
}

/**
 * Compares the live checkout with what the owner approved. Any difference halts, including a lower
 * total. The total is compared before the items so that a price change is reported as one.
 */
export function checkObserved(observed: ObservedCheckout, quote: Quote, approval: Approval, merchant: Merchant): Failure | null {
  if (approval.quoteHash !== quoteHash(quote) || approval.merchantId !== merchant.id || approval.total !== quote.totals.total || approval.currency !== quote.currency) {
    return failure("INTERNAL", "The stored approval does not match the stored quote.");
  }
  if (observed.merchantOrigin !== merchant.origin || observed.merchantOrigin !== quote.merchantOrigin) {
    return failure("MERCHANT_NOT_ALLOWED", "The checkout moved to a different site than the approved merchant.", merchant.origin, observed.merchantOrigin);
  }
  if (observed.paymentOrigin !== merchant.origin && !merchant.paymentOrigins.includes(observed.paymentOrigin)) {
    return failure(
      "PAYMENT_ORIGIN_NOT_ALLOWED",
      "The checkout would send the card to a site that is not registered for this merchant.",
      [...merchant.paymentOrigins, merchant.origin].join(", "),
      observed.paymentOrigin,
    );
  }
  if (observed.currency !== approval.currency) {
    return failure("TOTAL_MISMATCH", "The checkout currency is not the one that was approved.", approval.currency, observed.currency);
  }
  if (observed.totals.total !== approval.total) {
    return failure(
      "TOTAL_MISMATCH",
      "The checkout total is not the total that was approved.",
      formatMoney(approval.total, approval.currency),
      formatMoney(observed.totals.total, approval.currency),
    );
  }
  if (!sameLines(observed.lines, quote.lines)) {
    return failure(
      "ITEM_MISMATCH",
      "The items in the checkout are not the ones that were approved.",
      describeLines(quote.lines, quote.currency),
      describeLines(observed.lines, observed.currency),
    );
  }
  return null;
}

export function validatePolicy(policy: OwnerPolicy): void {
  for (const name of ["perPurchaseCap", "dailyCap"] as const) {
    if (!Number.isSafeInteger(policy[name]) || policy[name] < 0) throw new RangeError(`policy.${name} must be a whole number of minor units`);
  }
}
