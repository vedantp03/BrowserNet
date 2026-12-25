import {
  CautionSchema,
  CheckoutHalt,
  LineSchema,
  ListingSchema,
  StoreRecordSchema,
  quoteHash,
  QuoteSchema,
  ReviewSchema,
  TotalsSchema,
  type Caution,
  type Failure,
  type Listing,
  type Merchant,
  type Quote,
  type QuoteResult,
  type RouteKind,
  type RouteState,
  untilAborted,
} from "@browsernet/contracts";
import { z } from "zod";
import { runBounded } from "./async.ts";
import { createNotes, isIn, type Kernel } from "./kernel.ts";
import { cleanFailure, cleanReview, failed, PlausibleMoneySchema } from "./outcomes.ts";
import { allowsMerchant, checkQuote, DAY_MS } from "./policy.ts";
import { storableRouteState, type Change, type PurchaseRow } from "./store.ts";
import { CardDataError, cleanText, cleanUrl, describeError } from "./text.ts";

const ABORT_GRACE_MS = 2_000;
const SIMILAR_DAYS = 7;
const MERCHANT_RECORD_DAYS = 90;
/** Titles are cleaned and shortened by core, so an odd one is no reason to refuse the quote. */
const LooseQuoteSchema = QuoteSchema.extend({
  lines: z.array(LineSchema.extend({ title: z.string(), imageUrl: z.string().optional() })).min(1),
  totals: TotalsSchema.extend({ total: PlausibleMoneySchema }),
});

/**
 * Gets a quote for a draft and records it, or records why there is none. Leaves the draft alone when stopped.
 * When only the owner's account is in the way, the purchase waits for the owner instead of failing.
 */
export async function quoteDraft(kernel: Kernel, row: PurchaseRow, stop: AbortSignal): Promise<void> {
  const since = kernel.now();
  const found = await findQuote(kernel, row, stop);
  if (found === null) return;
  const { failure = null, ...known } = found.fields ?? {};
  const change: Change =
    failure?.code === "ACCOUNT_NOT_READY" && kernel.account != null
      ? { to: "on_hold", fields: { ...known, hold: { message: failure.message, since } }, data: { message: failure.message } }
      : found;
  await kernel.persist(row.purchase.id, (current) => (isIn(current, "draft") ? change : null));
}

/** Has a purchase on hold tried again when the owner has connected their account since it was last tried. */
export async function leaveHold(kernel: Kernel, { purchase }: PurchaseRow, stop: AbortSignal): Promise<boolean> {
  if (kernel.account == null || purchase.hold === null) return false;
  const status = await untilAborted(kernel.account.status(), stop).catch((error: unknown) => {
    if (stop.aborted) return null;
    throw error;
  });
  if (status === null) return false;
  const { state, connectedAt } = status;
  if (state !== "connected" || connectedAt === null || Date.parse(connectedAt) <= Date.parse(purchase.hold.since)) return false;
  return (await kernel.advance(purchase.id, (current) => (isIn(current, "on_hold") ? { to: "draft" } : null))).changed;
}

async function findQuote(kernel: Kernel, row: PurchaseRow, stop: AbortSignal): Promise<Change | null> {
  const { purchase } = row;
  const { request } = purchase;
  const merchant = kernel.merchant(request.merchantId);
  if (merchant === null || !allowsMerchant(kernel.policy, merchant)) {
    return failed({ code: "MERCHANT_NOT_ALLOWED", message: "The owner has not allowed purchases from this merchant." });
  }

  for (const route of merchant.routes) {
    const adapter = kernel.routes[route];
    if (adapter === undefined) {
      await kernel.record(purchase.id, [{ actor: "system", type: "quote.route_missing", data: { route } }]);
      continue;
    }
    const notes = createNotes(kernel, purchase.id);
    const { quoteTimeoutMs } = kernel.timing;
    const run = await runBounded((signal) => adapter.quote(kernel.context(purchase, merchant, signal, notes)), {
      timeoutMs: quoteTimeoutMs,
      graceMs: Math.min(ABORT_GRACE_MS, quoteTimeoutMs),
      stop,
    });
    notes.close();
    await notes.flush();
    if (run.aborted === "stopped") return null;
    if (run.settled?.kind !== "value") {
      const error = run.settled?.error;
      if (error instanceof CheckoutHalt) return failed(cleanFailure(error.failure, purchase));
      if (run.aborted === "timeout") return failed({ code: "CHECKOUT_TIMEOUT", message: "The merchant did not produce a quote in time." });
      return failed(
        { code: "INTERNAL", message: "The checkout adapter failed while getting a quote." },
        { events: [{ actor: "system", type: "adapter.error", data: { route, step: "quote", ...describeError(error, false) } }] },
      );
    }
    const result = run.settled.value;
    if (result.kind === "failed") {
      const change = failed(cleanFailure(result.failure, purchase));
      return { ...change, fields: { ...change.fields, ...nameOfStore(result), ...listingOf(result) } };
    }
    if (result.kind === "quoted") return acceptQuote(kernel, row, merchant, route, result);
    await kernel.record(purchase.id, [{ actor: "system", type: "quote.route_unsupported", data: { route, detail: cleanText(String(result.detail), 300) } }]);
  }
  return failed({ code: "MERCHANT_ERROR", message: "None of the checkout routes BrowserNet has work with this merchant." });
}

type Quoted = Extract<QuoteResult, { kind: "quoted" }>;

function nameOfStore({ merchantName }: { merchantName?: string }): { merchantName?: string } {
  const name = merchantName === undefined ? "" : cleanText(merchantName, 80);
  return name === "" ? {} : { merchantName: name };
}

function listingOf({ listing }: { listing?: Listing }): { listing?: Listing } {
  const { data } = ListingSchema.extend({ title: z.string() }).safeParse(listing);
  const title = cleanText(data?.title ?? "", 200);
  return data === undefined || title === "" ? {} : { listing: { ...data, title } };
}

async function acceptQuote(kernel: Kernel, row: PurchaseRow, merchant: Merchant, route: RouteKind, result: Quoted): Promise<Change> {
  const { request } = row.purchase;
  const parsed = LooseQuoteSchema.safeParse(result.quote);
  const extras = z.object({ review: ReviewSchema.nullable().default(null), cautions: z.array(CautionSchema).default([]), store: StoreRecordSchema.nullable().default(null) }).safeParse(result);
  if (!parsed.success || !extras.success) return failed({ code: "PROTOCOL_ERROR", message: "The merchant's quote could not be read." });
  const review = extras.data.review === null ? null : cleanReview(extras.data.review);
  if (review === null && extras.data.review !== null) {
    return failed({ code: "PROTOCOL_ERROR", message: "The merchant requires a notice that BrowserNet cannot show in full." });
  }

  // The adapter's clock and ours can differ, so only the length of its validity is taken from it.
  const validFor = Math.min(kernel.timing.quoteTtlMs, Date.parse(parsed.data.expiresAt) - Date.parse(parsed.data.quotedAt));
  if (validFor <= 0) return failed({ code: "QUOTE_EXPIRED", message: "The merchant's quote had already expired when it arrived." });
  const quotedAt = kernel.clock();
  const quote: Quote = {
    ...parsed.data,
    lines: parsed.data.lines.map(({ imageUrl, ...line }) => {
      const image = imageUrl === undefined ? null : cleanUrl(imageUrl, null);
      return { ...line, sku: cleanText(line.sku, 128) || "unknown", title: cleanText(line.title, 200) || request.sku, ...(image === null ? {} : { imageUrl: image }) };
    }),
    quotedAt: quotedAt.toISOString(),
    expiresAt: new Date(quotedAt.getTime() + validFor).toISOString(),
  };

  const spentToday = await kernel.store.spentSince(kernel.policy.currency, new Date(quotedAt.getTime() - DAY_MS).toISOString());
  const problem = checkQuote({ quote, route, request, merchant, policy: kernel.policy, spentToday });
  if (problem !== null) return failed(safeText(problem));

  let routeState: RouteState;
  try {
    routeState = storableRouteState(result.routeState);
  } catch (error) {
    const type = error instanceof CardDataError ? "security.card_data_rejected" : "adapter.error";
    return failed(
      { code: "INTERNAL", message: "The checkout adapter returned data that must not be stored." },
      { events: [{ actor: "system", type, data: { source: "quote route state", route } }] },
    );
  }
  const hash = quoteHash(quote);
  const cautions = [...(await findCautions(kernel, row)), ...extras.data.cautions];
  return {
    to: "quoted",
    actor: "merchant",
    fields: { quote, quoteHash: hash, cautions, review, store: extras.data.store, ...nameOfStore(result) },
    data: { route, quoteHash: hash, total: quote.totals.total, currency: quote.currency, ...(cautions.length > 0 && { cautions: cautions.map(({ code }) => code) }) },
    route,
    routeState,
  };
}

/** What earlier purchases say about this one. */
async function findCautions(kernel: Kernel, { purchase }: PurchaseRow): Promise<Caution[]> {
  const { merchantId, sku } = purchase.request;
  const daysAgo = (days: number): string => new Date(kernel.clock().getTime() - days * DAY_MS).toISOString();
  const { similar, orders, cancelled } = await kernel.store.history({
    id: purchase.id,
    merchantId,
    sku,
    similarSince: daysAgo(SIMILAR_DAYS),
    ordersSince: daysAgo(MERCHANT_RECORD_DAYS),
  });
  const cautions: Caution[] = [];
  if (similar !== null) {
    const { id, agentId, state, createdAt } = similar.purchase;
    cautions.push({ code: "SIMILAR_PURCHASE", purchaseId: id, agentId, state, at: createdAt });
  }
  if (cancelled > 0) cautions.push({ code: "MERCHANT_CANCELS_ORDERS", cancelled, orders });
  return cautions;
}

/** `expected` and `observed` can quote the merchant. */
function safeText(failure: Failure): Failure {
  return {
    ...failure,
    ...(failure.expected === undefined ? {} : { expected: cleanText(failure.expected, 300) }),
    ...(failure.observed === undefined ? {} : { observed: cleanText(failure.observed, 300) }),
  };
}
