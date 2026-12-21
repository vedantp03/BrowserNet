import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CurrencySchema, LineSchema, TotalsSchema, type Merchant, type Order, type RouteContext } from "@browsernet/contracts";
import { sleep } from "./http.ts";
import { readContents, readGrandTotal, type CheckoutContents } from "./mapping.ts";
import { toOrder, type CheckoutApi, type Reply } from "./merchant-api.ts";
import { failed, problemFromRefusal, problemWithCheckout, problemWithoutCheckout, type Problem } from "./outcomes.ts";
import type { Checkout } from "./wire.ts";

/** Everything needed to repeat the one payment request exactly. Written once, before it is first sent. */
export const SubmissionSchema = z.object({
  idempotencyKey: z.string().min(16),
  /** The serialized request. It holds the merchant's single-use token and never the card. */
  body: z.string().min(1),
  /** After this moment the request is never sent again. See `mayReplay`. */
  replayUntil: z.iso.datetime(),
  /** What the merchant showed when the owner's approval was last checked against it. */
  lines: z.array(LineSchema),
  totals: TotalsSchema,
  currency: CurrencySchema,
});
export type Submission = z.infer<typeof SubmissionSchema>;

export const MAX_REPLAYS = 2;

/** What this process knows about a submission beyond the persisted state. */
export interface Attempt {
  replays: number;
  /** The merchant has shown that it received the request, so sending it again could only do harm. */
  answered: boolean;
  /** `commitSubmit` has not given permission, so nothing was sent and nothing may be sent. */
  withheld: boolean;
  forgetAfter: number;
}

export interface Run {
  ctx: RouteContext;
  api: CheckoutApi;
  sessionId: string;
  submission: Submission | null;
  now(): number;
}

type Pending = { kind: "pending"; state: "in_progress" | "payable" | "unclear"; detail: string };
export type Verdict = { kind: "order"; order: Order } | Problem | Pending;

const IN_PROGRESS: Pending = { kind: "pending", state: "in_progress", detail: "The merchant is still processing the order." };
const PAYABLE: Pending = { kind: "pending", state: "payable", detail: "The merchant still shows the checkout as unpaid and has not said what became of the payment." };
const UNCLEAR: Pending = { kind: "pending", state: "unclear", detail: "The merchant has given no usable answer about this checkout." };
const KEY_CONFLICT: Pending = { kind: "pending", state: "unclear", detail: "The merchant says the payment key was used for a different request, so nothing was sent again." };

/** Statuses that mean the request itself was turned away. 408, 409, 425 and 429 leave open what happened. */
const TURNED_AWAY = new Set([400, 401, 402, 403, 404, 405, 410, 413, 415, 422]);

async function readOrder(run: Run, checkout: Checkout): Promise<Order | null> {
  if (!checkout.order) return null;
  const order = await run.api.order(checkout.order.id, run.sessionId);
  if (order !== null) return order;
  run.ctx.note("ucp.order_lookup_failed");
  const money = readGrandTotal(checkout);
  if (money === null) return null;
  return toOrder({ id: checkout.order.id, permalink: checkout.order.permalink_url, status: "placed", ...money, refunded: 0 }, run.ctx.merchant);
}

/**
 * Reads one response as evidence about the submission. Only an explicit statement by the merchant gives a
 * final verdict. An error without a checkout is final only as the direct answer to the first Complete,
 * because a merchant may stop serving a checkout after it has completed.
 */
export async function judge(run: Run, reply: Reply, source: "complete" | "replay" | "get"): Promise<Verdict> {
  const merchant: Merchant = run.ctx.merchant;
  if (reply.kind === "lost" || reply.kind === "refused") return UNCLEAR;
  if (reply.kind === "error") {
    return (source === "complete" ? problemWithoutCheckout(reply.messages, reply.continueUrl, merchant.origin) : null) ?? UNCLEAR;
  }
  const { checkout } = reply;
  if (checkout.status === "complete_in_progress") return IN_PROGRESS;
  if (checkout.status === "completed" || (checkout.status === "canceled" && checkout.order)) {
    const order = await readOrder(run, checkout);
    return order === null ? UNCLEAR : { kind: "order", order };
  }
  const { submission } = run;
  const expected = submission && { total: submission.totals.total, currency: submission.currency };
  const problem = problemWithCheckout(checkout, { merchantOrigin: merchant.origin, expected, submitted: true });
  if (problem) return problem;
  if (checkout.status === "ready_for_complete") return PAYABLE;
  return source === "get" ? UNCLEAR : failed("MERCHANT_ERROR", "The merchant did not accept the payment and placed no order.");
}

function showsSubmittedContents(checkout: Checkout, submission: Submission): boolean {
  const essentials = ({ lines, totals, currency }: CheckoutContents) => ({
    lines: lines.map(({ sku, quantity, unitPrice }) => ({ sku, quantity, unitPrice })),
    totals: { ...totals },
    currency,
  });
  try {
    return isDeepStrictEqual(essentials(readContents(checkout)), essentials(submission));
  } catch {
    return false;
  }
}

/**
 * UCP lets a platform repeat the identical Complete request, with the same key, when the response was lost
 * and Get Checkout does not settle what happened. That cannot place a second order: the merchant answers a
 * known key with its stored result, and one checkout yields at most one order. It can still place the first
 * order later than the owner expects, or at a price the owner never saw, since the request carries no
 * total. So it is only repeated shortly after the approval was last checked, while the checkout is exactly
 * as it was then, a few times at most, and never once the merchant has reacted to it.
 */
function mayReplay(run: Run, attempt: Attempt, reply: Reply): run is Run & { submission: Submission } {
  return (
    run.submission !== null &&
    reply.kind === "checkout" &&
    !attempt.answered &&
    !attempt.withheld &&
    attempt.replays < MAX_REPLAYS &&
    !run.ctx.signal.aborted &&
    run.now() < Date.parse(run.submission.replayUntil) &&
    showsSubmittedContents(reply.checkout, run.submission)
  );
}

async function replay(run: Run & { submission: Submission }, attempt: Attempt): Promise<Verdict> {
  attempt.replays += 1;
  run.ctx.note("ucp.complete_replayed", { replay: attempt.replays });
  const reply = await run.api.complete(run.sessionId, run.submission.body, run.submission.idempotencyKey);
  if (reply.kind === "refused") {
    attempt.replays = MAX_REPLAYS;
    if (reply.status === 409) return KEY_CONFLICT;
  }
  const verdict = await judge(run, reply, "replay");
  noteAnswer(attempt, verdict);
  return verdict;
}

function noteAnswer(attempt: Attempt, verdict: Verdict): void {
  if (verdict.kind !== "pending" || verdict.state === "in_progress") attempt.answered = true;
}

/**
 * Follows a submission from the answer to Complete until the merchant says what happened or the time for
 * this step is used up. Polls with Get Checkout, and stops at the checkout's `expires_at`.
 */
export async function follow(
  run: Run,
  attempt: Attempt,
  first: Reply,
  expires: number,
  timing: { pollInitialMs: number; pollMaxMs: number; recoverForMs: number },
): Promise<Verdict> {
  let verdict = await judge(run, first, "complete");
  noteAnswer(attempt, verdict);
  // A refusal of the only request ever sent means no order, once Get Checkout does not contradict it.
  const refusal = first.kind === "refused" && TURNED_AWAY.has(first.status) ? problemFromRefusal(first.status, first.messages) : null;
  if (verdict.kind === "pending") {
    run.ctx.note("ucp.recovering", { reason: first.kind === "lost" ? first.reason : verdict.state });
  }

  const startedAt = performance.now();
  let expiresAt = first.kind === "checkout" && first.checkout.expires_at ? Date.parse(first.checkout.expires_at) : expires;
  let delay = timing.pollInitialMs;
  let payableSightings = 0;
  while (verdict.kind === "pending" && verdict !== KEY_CONFLICT) {
    if (performance.now() - startedAt + delay > timing.recoverForMs || run.now() + delay >= expiresAt) break;
    await sleep(delay, run.ctx.signal);
    if (run.ctx.signal.aborted) break;
    delay = Math.min(delay * 2, timing.pollMaxMs);

    const reply = await run.api.get(run.sessionId);
    if (reply.kind === "checkout" && reply.checkout.expires_at) expiresAt = Date.parse(reply.checkout.expires_at);
    verdict = await judge(run, reply, "get");
    noteAnswer(attempt, verdict);
    if (verdict.kind !== "pending" || verdict.state === "in_progress") continue;
    if (refusal !== null && reply.kind !== "lost") return refusal;
    if (verdict.state !== "payable") continue;
    // One look can race with a request that is still on its way, so the checkout must stay unpaid across a wait.
    payableSightings += 1;
    if (payableSightings >= 2 && mayReplay(run, attempt, reply)) {
      verdict = await replay(run, attempt);
      payableSightings = 0;
      delay = timing.pollInitialMs;
    }
  }
  return verdict;
}

/**
 * One look at a submission, with at most one replay. Core can record a submission and still refuse it, for
 * example when it was stopped while writing the record. This process then knows that nothing was sent.
 */
export async function lookAgain(run: Run, attempt: Attempt, pauseMs: number): Promise<Verdict> {
  const first = await run.api.get(run.sessionId);
  const verdict = await judge(run, first, "get");
  noteAnswer(attempt, verdict);
  if (attempt.withheld && verdict === PAYABLE) {
    return failed("CHECKOUT_INTERRUPTED", "The checkout was stopped before the payment was sent. Nothing was paid.");
  }
  if (verdict !== PAYABLE || !mayReplay(run, attempt, first)) return verdict;

  await sleep(pauseMs, run.ctx.signal);
  const second = await run.api.get(run.sessionId);
  const latest = await judge(run, second, "get");
  noteAnswer(attempt, latest);
  if (latest !== PAYABLE || !mayReplay(run, attempt, second)) return latest;
  return replay(run, attempt);
}
