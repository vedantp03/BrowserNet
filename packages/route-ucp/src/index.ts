import { z } from "zod";
import type {
  ExecuteHooks,
  ExecuteResult,
  InspectResult,
  ObservedCheckout,
  Quote,
  QuoteResult,
  RouteAdapter,
  RouteContext,
} from "@browsernet/contracts";
import { createHttpClient } from "./http.ts";
import { findCardHandler, nextUpdate, ProtocolProblem, readContents, toObserved, type CardHandler } from "./mapping.ts";
import { checkEndpoint, createCheckoutApi, createIdempotencyKey, discover, type CheckoutApi, type Reply } from "./merchant-api.ts";
import {
  errorsIn,
  failed,
  problemFromLoss,
  problemFromRefusal,
  problemWithCheckout,
  problemWithoutCheckout,
  safeCode,
  type Problem,
} from "./outcomes.ts";
import { follow, lookAgain, SubmissionSchema, type Attempt, type Run, type Submission } from "./submission.ts";
import { CARD_HANDLER, type Checkout } from "./wire.ts";

export interface UcpTiming {
  /** For every request except Complete Checkout. */
  requestTimeoutMs: number;
  /** Complete waits for the issuer, so it gets longer. Running out of it is a lost response, not a failure. */
  completeTimeoutMs: number;
  pollInitialMs: number;
  pollMaxMs: number;
  /** How long `execute` follows a submission itself before it leaves the rest to `inspect`. */
  recoverForMs: number;
  /** How long after `commitSubmit` the identical request may still be repeated. */
  replayWindowMs: number;
  /** Upper limit for a quote's life. The checkout's own `expires_at` can make it shorter. */
  quoteTtlMs: number;
}

const DEFAULT_TIMING: UcpTiming = {
  requestTimeoutMs: 10_000,
  completeTimeoutMs: 20_000,
  pollInitialMs: 250,
  pollMaxMs: 2_000,
  recoverForMs: 10_000,
  replayWindowMs: 60_000,
  quoteTtlMs: 15 * 60_000,
};

export interface UcpRouteOptions {
  fetch?: typeof fetch;
  timing?: Partial<UcpTiming>;
  clock?: () => Date;
  /** Profile URI for the UCP-Agent header. The default is a reserved name, since no profile is hosted yet. */
  agentProfile?: string;
}

const RouteStateSchema = z.object({
  sessionId: z.string().min(1).max(255),
  endpoint: z.string(),
  submission: SubmissionSchema.optional(),
});
type UcpRouteState = z.infer<typeof RouteStateSchema>;

const MAX_UPDATES = 5;

type Payable = { kind: "payable"; checkout: Checkout; observed: ObservedCheckout; handler: CardHandler };

export function createUcpRoute(options: UcpRouteOptions = {}): RouteAdapter {
  const timing = { ...DEFAULT_TIMING, ...options.timing };
  const clock = options.clock ?? (() => new Date());
  const now = () => clock().getTime();
  const http = createHttpClient({
    fetch: options.fetch ?? ((input, init) => fetch(input, init)),
    agentProfile: options.agentProfile ?? "https://browsernet.example/.well-known/ucp",
  });
  /** Submissions made or followed by this process, by checkout. */
  const attempts = new Map<string, Attempt>();
  /** Checkouts with an `execute` in progress. A second one must not read the first one's order as a failure. */
  const executing = new Set<string>();

  const apiFor = (ctx: RouteContext, endpoint: string): CheckoutApi =>
    createCheckoutApi({
      http,
      endpoint,
      merchant: ctx.merchant,
      signal: ctx.signal,
      requestTimeoutMs: timing.requestTimeoutMs,
      completeTimeoutMs: timing.completeTimeoutMs,
    });

  function readState(ctx: RouteContext, routeState: unknown): UcpRouteState | null {
    const state = RouteStateSchema.safeParse(routeState);
    return state.success && checkEndpoint(state.data.endpoint, ctx.merchant) === state.data.endpoint ? state.data : null;
  }

  const newAttempt = (): Attempt => ({ replays: 0, answered: false, withheld: false, forgetAfter: now() + timing.replayWindowMs });

  function startAttempt(state: UcpRouteState): Attempt {
    for (const [key, { forgetAfter }] of attempts) if (forgetAfter < now()) attempts.delete(key);
    const attempt = newAttempt();
    attempts.set(attemptKey(state), attempt);
    return attempt;
  }

  async function quote(ctx: RouteContext): Promise<QuoteResult> {
    const found = await discover(http, ctx.merchant, ctx.signal, timing.requestTimeoutMs);
    if (found.kind === "unsupported") return found;
    if (found.kind === "refused") return problemFromRefusal(found.status, []);
    if (found.kind === "lost") return problemFromLoss(found.reason, ctx.signal);

    const api = apiFor(ctx, found.endpoint);
    const { request, buyer, merchant } = ctx;
    let reply = await api.create({ line_items: [{ item: { id: request.sku }, quantity: request.quantity }] });
    for (let updates = 0; ; updates += 1) {
      const checkout = checkoutOr(reply, ctx);
      if ("kind" in checkout) return asQuoteFailure(checkout);
      if (checkout.status === "completed" || checkout.status === "complete_in_progress") {
        return failed("PROTOCOL_ERROR", "The merchant reports a new checkout as already paid.");
      }
      const problem = problemWithCheckout(checkout, { merchantOrigin: merchant.origin, expected: null, submitted: false });
      const fixable = checkout.status === "incomplete" && errorsIn(checkout.messages).every(({ severity }) => (severity ?? "recoverable") === "recoverable");
      // Missing details are normal until everything has been sent. Known codes, such as out of stock, are not.
      if (problem && !(fixable && problem.kind === "failed" && problem.failure.code === "MERCHANT_ERROR")) return asQuoteFailure(problem);

      const update = nextUpdate(checkout, request, buyer, updates > 0);
      if (update === null || updates === MAX_UPDATES) {
        if (problem) return asQuoteFailure(problem);
        if (update !== null || checkout.status !== "ready_for_complete") {
          return failed("MERCHANT_ERROR", "The merchant's checkout did not become ready for payment.");
        }
        return toQuote(ctx, checkout, found.endpoint);
      }
      reply = await api.update(checkout.id, update);
    }
  }

  function toQuote(ctx: RouteContext, checkout: Checkout, endpoint: string): QuoteResult {
    if (findCardHandler(checkout) === null) {
      return { kind: "unsupported", detail: `The merchant's checkout does not accept ${CARD_HANDLER}.` };
    }
    const contents = readContents(checkout);
    if (contents.currency !== ctx.merchant.currency) {
      return failed("PROTOCOL_ERROR", "The merchant quoted a different currency from the one it is registered with.", {
        expected: ctx.merchant.currency,
        observed: contents.currency,
      });
    }
    const quotedAt = now();
    const expiresAt = Math.min(quotedAt + timing.quoteTtlMs, expiryOf(checkout));
    if (expiresAt <= quotedAt) return failed("QUOTE_EXPIRED", "The merchant's checkout had already expired when it was quoted.");
    noteWarnings(ctx, checkout);
    return {
      kind: "quoted",
      quote: {
        merchantId: ctx.merchant.id,
        merchantOrigin: new URL(endpoint).origin,
        route: "ucp",
        ...contents,
        quotedAt: new Date(quotedAt).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
      },
      routeState: { sessionId: checkout.id, endpoint } satisfies UcpRouteState,
    };
  }

  /** A fresh Get Checkout. Anything but a payable checkout ends the attempt, since nothing was submitted yet. */
  async function observePayable(ctx: RouteContext, api: CheckoutApi, state: UcpRouteState, approved: Quote): Promise<Payable | Problem> {
    const checkout = checkoutOr(await api.get(state.sessionId), ctx);
    if ("kind" in checkout) return checkout;
    if (checkout.status === "completed" || checkout.status === "complete_in_progress") {
      return failed("PROTOCOL_ERROR", "The merchant reports this checkout as already paid, although BrowserNet has not paid it.");
    }
    const expected = { total: approved.totals.total, currency: approved.currency };
    const problem = problemWithCheckout(checkout, { merchantOrigin: ctx.merchant.origin, expected, submitted: false });
    if (problem) return problem;
    if (checkout.status !== "ready_for_complete") return failed("MERCHANT_ERROR", "The merchant's checkout is no longer ready for payment.");
    if (expiryOf(checkout) <= now()) return failed("QUOTE_EXPIRED", "The merchant's checkout expired before payment.");
    const handler = findCardHandler(checkout);
    if (handler === null) return failed("PROTOCOL_ERROR", "The merchant no longer offers a way to pay that BrowserNet supports.");
    return { kind: "payable", checkout, handler, observed: toObserved(readContents(checkout), state.endpoint, handler) };
  }

  const execute: RouteAdapter["execute"] = async (ctx, approved, routeState, hooks): Promise<ExecuteResult> => {
    const state = readState(ctx, routeState);
    if (state === null) return failed("INTERNAL", "The stored checkout could not be read. Nothing was paid.");
    const key = attemptKey(state);
    if (state.submission || attempts.has(key) || executing.has(key)) return ALREADY_STARTED;
    executing.add(key);
    try {
      return await pay(ctx, approved, state, hooks);
    } finally {
      executing.delete(key);
    }
  };

  async function pay(ctx: RouteContext, approved: Quote, state: UcpRouteState, hooks: ExecuteHooks): Promise<ExecuteResult> {
    const api = apiFor(ctx, state.endpoint);
    const before = await observePayable(ctx, api, state, approved);
    if (before.kind !== "payable") return before;
    const credential = await hooks.authorizePayment(before.observed);
    if (before.handler.origin !== ctx.merchant.origin && !ctx.merchant.paymentOrigins.includes(before.handler.origin)) {
      return failed("PAYMENT_ORIGIN_NOT_ALLOWED", "The merchant asked for the card at an address that is not registered for it.", {
        expected: ctx.merchant.paymentOrigins.join(", ").slice(0, 300),
        observed: before.handler.origin.slice(0, 300),
      });
    }

    const tokenized = await credential.use((card) => api.tokenize(before.handler, state.sessionId, card));
    if (tokenized.kind === "lost") return problemFromLoss(tokenized.reason, ctx.signal);
    if (tokenized.kind === "refused") {
      if (tokenized.status === 403) return problemFromRefusal(403, []);
      return failed("MERCHANT_ERROR", `The payment service did not accept the card (HTTP status ${tokenized.status}). Nothing was paid.`);
    }
    if (tokenized.kind === "unsafe") {
      return failed("PROTOCOL_ERROR", "The payment service answered with card data instead of a token. Nothing was paid.");
    }
    ctx.note("ucp.card_tokenized", { paymentOrigin: before.handler.origin });

    const after = await observePayable(ctx, api, state, approved);
    if (after.kind !== "payable") return after;
    if (after.handler.id !== before.handler.id || after.handler.origin !== before.handler.origin) {
      return failed("PROTOCOL_ERROR", "The merchant changed its payment service during the checkout. Nothing was paid.");
    }
    const { lines, totals, currency } = after.observed;
    const submission: Submission = {
      idempotencyKey: createIdempotencyKey(),
      body: JSON.stringify({
        payment: {
          instruments: [
            {
              id: "pi_1",
              handler_id: after.handler.id,
              type: "card",
              selected: true,
              display: { brand: credential.brand, last_digits: credential.last4 },
              credential: { type: "token", token: tokenized.token },
            },
          ],
        },
      }),
      replayUntil: new Date(Math.min(now() + timing.replayWindowMs, expiryOf(after.checkout))).toISOString(),
      lines,
      totals,
      currency,
    };
    const attempt = startAttempt(state);
    attempt.withheld = true;
    await hooks.commitSubmit(after.observed, { ...state, submission } satisfies UcpRouteState);
    if (ctx.signal.aborted) return problemFromLoss("aborted", ctx.signal);
    attempt.withheld = false;
    const first = await api.complete(state.sessionId, submission.body, submission.idempotencyKey);
    const run: Run = { ctx, api, sessionId: state.sessionId, submission, now };
    const verdict = await follow(run, attempt, first, expiryOf(after.checkout), timing);
    if (verdict.kind === "order") return { kind: "confirmed", order: verdict.order };
    return verdict.kind === "pending" ? { kind: "uncertain", detail: verdict.detail } : verdict;
  }

  /**
   * Looks up what became of a submission. Right after an interrupted one this can repeat the identical
   * request, which `mayReplay` limits so that a late inspection never buys anything. Once that window has
   * closed, a checkout that still looks payable is inconclusive and the owner decides.
   */
  const inspect: RouteAdapter["inspect"] = async (ctx, routeState): Promise<InspectResult> => {
    const state = readState(ctx, routeState);
    if (state === null) return { kind: "none", conclusive: false, detail: "The stored checkout could not be read." };
    const api = apiFor(ctx, state.endpoint);
    if (ctx.order !== null) {
      // Only the order itself can say what became of it. Merchants drop a finished checkout, and one that is
      // still there says "completed" even after the order was cancelled.
      const order = await api.order(ctx.order.id, state.sessionId);
      return order === null ? { kind: "none", conclusive: false, detail: "The merchant gave no answer about the order." } : { kind: "order", order };
    }
    const run: Run = { ctx, api, sessionId: state.sessionId, submission: state.submission ?? null, now };
    const attempt = attempts.get(attemptKey(state)) ?? (state.submission ? startAttempt(state) : newAttempt());
    const verdict = await lookAgain(run, attempt, timing.pollInitialMs);
    switch (verdict.kind) {
      case "order":
      case "handoff":
        return verdict;
      case "failed":
        return { kind: "none", conclusive: true, failure: verdict.failure, detail: verdict.failure.message };
      case "pending":
        return { kind: "none", conclusive: false, detail: verdict.detail };
    }
  };

  return {
    route: "ucp",
    quote: (ctx) => quote(ctx).catch(protocolFailure),
    // A CheckoutHalt from a hook passes through here untouched.
    execute: (ctx, approved, routeState, hooks) => execute(ctx, approved, routeState, hooks).catch(protocolFailure),
    inspect,
  };
}

const ALREADY_STARTED: ExecuteResult = {
  kind: "uncertain",
  detail: "A payment for this checkout was already started, so nothing was sent again.",
};

const attemptKey = (state: UcpRouteState): string => `${state.endpoint} ${state.sessionId}`;

const expiryOf = (checkout: Checkout): number => (checkout.expires_at ? Date.parse(checkout.expires_at) : Infinity);

/** ProtocolProblem is only thrown while reading a checkout before the submission, so nothing was paid. */
function protocolFailure(error: unknown): { kind: "failed"; failure: ReturnType<typeof failed>["failure"] } {
  if (error instanceof ProtocolProblem) return failed("PROTOCOL_ERROR", error.message);
  throw error;
}

function checkoutOr(reply: Reply, ctx: RouteContext): Checkout | Problem {
  switch (reply.kind) {
    case "checkout":
      return reply.checkout;
    case "lost":
      return problemFromLoss(reply.reason, ctx.signal);
    case "refused":
      return problemFromRefusal(reply.status, reply.messages);
    case "error":
      return (
        problemWithoutCheckout(reply.messages, reply.continueUrl, ctx.merchant.origin) ??
        failed("MERCHANT_ERROR", `The merchant offers no checkout for this item (${safeCode(errorsIn(reply.messages)[0])}).`)
      );
  }
}

/** A quote has no handoff, so the owner gets the link with the failure instead. */
function asQuoteFailure(problem: Problem): QuoteResult {
  if (problem.kind === "failed") return problem;
  const { message, continueUrl } = problem.handoff;
  return failed("MERCHANT_ERROR", message, continueUrl === undefined ? {} : { continueUrl });
}

function noteWarnings(ctx: RouteContext, checkout: Checkout): void {
  const codes = checkout.messages.filter(({ type }) => type === "warning").map(safeCode);
  if (codes.length > 0) ctx.note("ucp.merchant_warnings", { codes: codes.slice(0, 10) });
}
