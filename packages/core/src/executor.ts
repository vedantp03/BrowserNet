import {
  CheckoutHalt,
  formatMoney,
  type Approval,
  type CredentialHandle,
  type ExecuteHooks,
  type ExecuteResult,
  type Failure,
  type FailureCode,
  type Merchant,
  type ObservedCheckout,
  type Purchase,
  type Quote,
  type RouteAdapter,
  type RouteState,
  type Spend,
  type SpendRequest,
} from "@browsernet/contracts";
import { runBounded, sleep, type BoundedRun } from "./async.ts";
import type { NewEvent } from "./audit.ts";
import { createNotes, isIn, type Advanced, type Kernel, type Notes } from "./kernel.ts";
import { cleanFailure, cleanHandoff, cleanOrder, cleanReview, failed, handedOff, isMerchantAnswer, ObservedCheckoutSchema, ordered } from "./outcomes.ts";
import { checkObserved, checkTerms, type Terms } from "./policy.ts";
import { storableRouteState, type Change, type PurchaseRow } from "./store.ts";
import { CardDataError, cleanText, cleanUrl, describeError } from "./text.ts";

const ABORT_GRACE_MS = 2_000;
/** A submission already under way may finish during a shutdown, which beats having to look it up later. */
const SUBMIT_GRACE_ON_STOP_MS = 10_000;
const WALLET_REQUEST_ATTEMPTS = 3;
/** One wallet call that hangs must not use up the whole `walletTimeoutMs`. */
const WALLET_CALL_TIMEOUT_MS = 30_000;

interface Checkout {
  approval: Approval;
  quote: Quote;
  merchant: Merchant;
  adapter: RouteAdapter;
  routeState: RouteState;
}

/** Takes an approved purchase through the wallet, unless the owner pays, and the one execution it will ever get. */
export async function pay(kernel: Kernel, row: PurchaseRow, stop: AbortSignal): Promise<void> {
  const { id, approval, quote } = row.purchase;
  const target = kernel.route(row);
  if (approval === null || quote === null || row.routeState === null || target === null) {
    const failure: Failure = { code: "INTERNAL", message: "The approved checkout can no longer be reached with the current configuration." };
    await kernel.persist(id, (current) => (isIn(current, "approved") ? failed(failure) : null));
    return;
  }
  const checkout: Checkout = { approval, quote, ...target, routeState: row.routeState };

  let spendId: string | null = null;
  if (checkout.merchant.payer === "browsernet") {
    const spend = await obtainSpend(kernel, id, checkout, stop);
    if (spend === null) return;
    spendId = spend.id;
  }
  // Not started while stopping: an approved purchase survives a restart, one in `paying` does not.
  if (stop.aborted) return;

  let claim: Advanced;
  try {
    claim = await kernel.advance(id, (current) => {
      if (!isIn(current, "approved")) return null;
      return expired(kernel, approval) ? failed(approvalExpired()) : { to: "paying", data: spendId === null ? { payer: "owner" } : { spendId: cleanText(spendId, 200) } };
    });
  } catch (error) {
    // The commit may have gone through. Executing now could mean executing twice, so give up instead.
    kernel.report("could not start a payment", error);
    await kernel.persist(id, (current) => (isIn(current, "paying") ? failed(interrupted()) : null));
    return;
  }
  // `paying` is entered once in a purchase's life, so only the call that entered it may execute.
  if (claim.changed && isIn(claim.row, "paying")) await execute(kernel, claim.row, checkout, spendId);
}

function expired(kernel: Kernel, approval: Approval): boolean {
  return kernel.clock().getTime() >= Date.parse(approval.expiresAt);
}

function approvalExpired(): Failure {
  return { code: "APPROVAL_EXPIRED", message: "The owner's approval expired before the payment was submitted." };
}

function interrupted(): Failure {
  return { code: "CHECKOUT_INTERRUPTED", message: "The checkout was interrupted before the payment was submitted. Nothing was charged." };
}

function spendContext(checkout: Checkout, kernel: Kernel): string {
  const { quote, merchant, approval } = checkout;
  const items = quote.lines.map((line) => `${line.quantity} x ${line.title}`).join(", ");
  return cleanText(
    `BrowserNet test-mode purchase of ${items} from ${merchant.name} (${merchant.origin}). ` +
      `${kernel.owner.buyer.firstName} approved this exact total of ${formatMoney(approval.total, approval.currency)}, ` +
      "including shipping and tax, after a shopping agent asked for the item. The card is for this one payment only.",
    1_000,
  );
}

/** An approved spend for the exact total, or null when the purchase moved on or the service is stopping. */
async function obtainSpend(kernel: Kernel, id: string, checkout: Checkout, stop: AbortSignal): Promise<Spend | null> {
  const { approval, quote, merchant } = checkout;
  const { wallet, timing } = kernel;
  const deadline = performance.now() + timing.walletTimeoutMs;
  const request: SpendRequest = {
    idempotencyKey: approval.id,
    merchant: structuredClone(merchant),
    lines: structuredClone(quote.lines),
    totals: structuredClone(quote.totals),
    currency: approval.currency,
    context: spendContext(checkout, kernel),
  };
  const giveUp = async (failure: Failure, extra: Pick<Change, "releaseSpend" | "events"> = {}): Promise<null> => {
    await kernel.persist(id, (current) => (isIn(current, "approved") ? failed(failure, extra) : null));
    return null;
  };

  let spendId: string | null = null;
  let failures = 0;
  while (!stop.aborted) {
    if (expired(kernel, approval)) return giveUp(approvalExpired());
    const remaining = deadline - performance.now();
    if (remaining <= 0) return giveUp({ code: "WALLET_UNAVAILABLE", message: "The spend was not approved in the wallet in time." });

    const known = spendId;
    const run: BoundedRun<Spend> = await runBounded(() => (known === null ? wallet.requestSpend(request) : wallet.getSpend(known)), {
      timeoutMs: Math.min(remaining, WALLET_CALL_TIMEOUT_MS),
      graceMs: 0,
      stop,
    });
    if (run.settled === null) {
      if (known === null) void run.eventually.then((late) => (late.kind === "value" ? keepLateSpend(kernel, id, late.value) : undefined));
      continue;
    }
    if (run.settled.kind === "threw") {
      failures += 1;
      const events: NewEvent[] = [{ actor: "wallet", type: "wallet.error", data: describeError(run.settled.error, false) }];
      if (known === null && failures >= WALLET_REQUEST_ATTEMPTS) {
        return giveUp({ code: "WALLET_UNAVAILABLE", message: "The wallet could not be asked for the spend." }, { events });
      }
      if (failures === 1) await kernel.record(id, events);
      await sleep(timing.walletPollMs, stop);
      continue;
    }

    const spend = run.settled.value;
    if (known === null) {
      if (!(await keepSpend(kernel, id, spend))) return null;
      spendId = spend.id;
    }
    switch (spend.status) {
      case "approved":
        // Only Link's test mode may let the merchant charge more, because its buffer cannot be turned off and no money moves.
        if (spend.maxCharge !== spend.amount && wallet.kind !== "link-test") {
          return giveUp(
            { code: "WALLET_UNAVAILABLE", message: "The wallet would let the merchant charge more than the owner approved.", expected: `${approval.total} ${approval.currency}`, observed: cleanText(`${spend.maxCharge} ${spend.currency}`, 300) },
            { events: [{ actor: "system", type: "policy.spend_mismatch", data: { approved: approval.total, spend: spend.maxCharge } }] },
          );
        }
        if (spend.amount === approval.total && spend.currency === approval.currency) return spend;
        return giveUp(
          {
            code: "WALLET_UNAVAILABLE",
            message: "The wallet approved a different amount than the owner did.",
            expected: `${approval.total} ${approval.currency}`,
            observed: cleanText(`${spend.amount} ${spend.currency}`, 300),
          },
          { events: [{ actor: "system", type: "policy.spend_mismatch", data: { approved: approval.total, spend: spend.amount } }] },
        );
      case "pending":
        await sleep(timing.walletPollMs, stop);
        break;
      case "denied":
        return giveUp({ code: "WALLET_DENIED", message: "The spend was denied in the wallet." }, { releaseSpend: false });
      default:
        return giveUp({ code: "WALLET_UNAVAILABLE", message: `The wallet ended the spend before it could be used (${cleanText(String(spend.status), 20)}).` }, { releaseSpend: false });
    }
  }
  return null;
}

/**
 * Stores the spend ID so that a crash cannot orphan it. False when the purchase was called off while
 * the wallet was answering, in which case the spend is marked for cancelling.
 */
async function keepSpend(kernel: Kernel, id: string, spend: Spend): Promise<boolean> {
  const url = spend.approvalUrl === null || spend.status !== "pending" ? null : cleanUrl(spend.approvalUrl, null);
  const event: NewEvent = {
    actor: "wallet",
    type: "wallet.spend_requested",
    data: { spendId: cleanText(spend.id, 200), status: spend.status, amount: spend.amount, maxCharge: spend.maxCharge, currency: spend.currency },
  };
  const walletMaxCharge = spend.maxCharge === spend.amount ? null : spend.maxCharge;
  const { row } = await kernel.persist(id, (current) => {
    if (isIn(current, "approved")) {
      if (current.spendId === spend.id && current.purchase.walletApprovalUrl === url) return null;
      return { spendId: spend.id, fields: { walletApprovalUrl: url, walletMaxCharge }, events: [event] };
    }
    return current.spendId === null ? { spendId: spend.id, releaseSpend: true, events: [event] } : null;
  });
  return isIn(row, "approved");
}

/** The wallet answered after core stopped waiting, so the spend has to be cancelled unless it is still wanted. */
async function keepLateSpend(kernel: Kernel, id: string, spend: Spend): Promise<void> {
  try {
    if (!(await keepSpend(kernel, id, spend))) kernel.wake(id);
  } catch (error) {
    kernel.report("could not record a late wallet spend", error);
  }
}

/** What the hooks have done so far. The database row stays the authority on whether anything was submitted. */
interface Gate {
  authorizeCalled: boolean;
  authorized: boolean;
  commitCalled: boolean;
  /** `commitSubmit` told the adapter to go ahead. */
  committed: boolean;
  /** `confirmHandoff` found the live checkout to be what the owner approved. */
  handoffConfirmed: boolean;
  halt: Failure | null;
}

async function execute(kernel: Kernel, row: PurchaseRow, checkout: Checkout, spendId: string | null): Promise<void> {
  const { id } = row.purchase;
  const { adapter, merchant, quote, routeState } = checkout;
  const { executeTimeoutMs } = kernel.timing;
  const notes = createNotes(kernel, id);
  const gate: Gate = { authorizeCalled: false, authorized: false, commitCalled: false, committed: false, handoffConfirmed: false, halt: null };

  const run = await runBounded(
    (signal) => {
      const hooks = createHooks({ kernel, id, checkout, spendId, gate, notes, signal });
      return adapter.execute(kernel.context(row.purchase, merchant, signal, notes), structuredClone(quote), structuredClone(routeState), hooks);
    },
    {
      timeoutMs: executeTimeoutMs,
      graceMs: Math.min(ABORT_GRACE_MS, executeTimeoutMs),
      stop: kernel.stopping(),
      stopDelayMs: () => (gate.commitCalled ? Math.min(SUBMIT_GRACE_ON_STOP_MS, executeTimeoutMs) : 0),
    },
  );
  notes.close();
  await notes.flush();
  if (run.settled === null) {
    kernel.runaways.add(id);
    void run.eventually.then(() => kernel.runaways.delete(id));
  }
  await kernel.persist(id, (current) => {
    if (isIn(current, "paying")) return beforeSubmit(current, run, gate);
    if (isIn(current, "submitted")) return afterSubmit(current, run, gate, merchant);
    return null;
  });
}

interface HookOptions {
  kernel: Kernel;
  id: string;
  checkout: Checkout;
  spendId: string | null;
  gate: Gate;
  notes: Notes;
  signal: AbortSignal;
}

/** In the same way as the ones that were approved, or the two could never be equal. */
const cleanTerms = ({ review, cautions }: Terms): Terms => ({ review: review === null ? null : cleanReview(review), cautions });

function createHooks({ kernel, id, checkout, spendId, gate, notes, signal }: HookOptions): ExecuteHooks {
  const { approval, quote, merchant } = checkout;

  const haltWith = (failure: Failure): CheckoutHalt => {
    gate.halt ??= failure;
    return new CheckoutHalt(failure);
  };
  const halt = (code: FailureCode, message: string): CheckoutHalt => haltWith({ code, message });

  /** Turns anything unexpected into a halt, which is the only error adapters know to pass on. */
  const guarded = async <T>(step: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof CheckoutHalt) throw error;
      if (error instanceof CardDataError) await kernel.record(id, [{ actor: "system", type: "security.card_data_rejected", data: { source: step } }]);
      kernel.report(`${step} failed`, error);
      throw halt("INTERNAL", "BrowserNet could not record this step, so it stopped the checkout.");
    }
  };

  const check = async (step: "authorize" | "commit" | "handoff", observed: ObservedCheckout, terms?: Terms): Promise<void> => {
    await notes.flush();
    const row = await kernel.store.get(id);
    if (signal.aborted || row === null || !isIn(row, "paying")) throw haltWith(interrupted());
    const parsed = ObservedCheckoutSchema.safeParse(observed);
    const problem: Failure | null = expired(kernel, approval)
      ? approvalExpired()
      : parsed.success
        ? (checkObserved(parsed.data, quote, approval, merchant) ?? (terms === undefined ? null : checkTerms(terms, row.purchase)))
        : { code: "PROTOCOL_ERROR", message: "The live checkout could not be read." };
    if (problem === null) return;
    const failure = cleanFailure(problem, row.purchase);
    const { code, expected, observed: seen } = failure;
    await kernel.record(id, [{ actor: "system", type: "policy.halted", data: { step, code, expected, observed: seen } }]);
    throw haltWith(failure);
  };

  return {
    authorizePayment: (observed, terms) =>
      guarded("authorizePayment", async () => {
        if (gate.authorizeCalled) throw halt("INTERNAL", "The checkout adapter asked for the card twice.");
        gate.authorizeCalled = true;
        if (spendId === null || merchant.payer !== "browsernet") throw halt("INTERNAL", "The checkout adapter asked for a card although the owner pays.");
        await check("authorize", observed, terms && cleanTerms(terms));
        let handle: CredentialHandle;
        try {
          handle = await kernel.wallet.credential(spendId);
        } catch (error) {
          await kernel.record(id, [{ actor: "wallet", type: "wallet.error", data: { step: "credential", ...describeError(error, true) } }]);
          throw halt("WALLET_UNAVAILABLE", "The wallet did not release the card.");
        }
        const card = { brand: cleanText(handle.brand, 40) || "card", last4: handle.last4 };
        if (!/^\d{4}$/.test(card.last4)) throw halt("WALLET_UNAVAILABLE", "The wallet returned a card that could not be used.");
        const { changed } = await kernel.advance(id, (current) =>
          isIn(current, "paying") && !signal.aborted && !expired(kernel, approval)
            ? { fields: { card }, events: [{ actor: "system", type: "payment.authorized", data: { ...card } }] }
            : null,
        );
        if (!changed) throw haltWith(interrupted());
        gate.authorized = true;
        return {
          brand: handle.brand,
          last4: handle.last4,
          use: async (fn) => {
            if (signal.aborted) throw haltWith(interrupted());
            return handle.use(fn);
          },
        };
      }),

    commitSubmit: (observed, routeState) =>
      guarded("commitSubmit", async () => {
        if (gate.commitCalled) throw halt("INTERNAL", "The checkout adapter tried to submit twice.");
        gate.commitCalled = true;
        if (!gate.authorized) throw halt("INTERNAL", "The checkout adapter tried to submit before the payment was authorized.");
        await check("commit", observed);
        const stored = storableRouteState(routeState);
        const { changed } = await kernel.advance(id, (current) =>
          isIn(current, "paying") && !signal.aborted && !expired(kernel, approval)
            ? { to: "submitted", routeState: stored, data: { total: approval.total, currency: approval.currency } }
            : null,
        );
        if (!changed) throw haltWith(expired(kernel, approval) ? approvalExpired() : interrupted());
        // Core stopped listening while the row was being written. Refusing now leaves a submitted purchase
        // that never was, which reconciliation settles. Going ahead could place an order nobody awaits.
        if (signal.aborted) throw haltWith(interrupted());
        gate.committed = true;
      }),

    confirmHandoff: (observed, terms) =>
      guarded("confirmHandoff", async () => {
        if (merchant.payer !== "owner") throw halt("INTERNAL", "The checkout adapter tried to have the owner pay where BrowserNet does.");
        await check("handoff", observed, cleanTerms(terms));
        await kernel.record(id, [{ actor: "system", type: "policy.handoff_confirmed", data: { total: approval.total, currency: approval.currency } }]);
        gate.handoffConfirmed = true;
      }),
  };
}

type Run = BoundedRun<ExecuteResult>;

function unpermittedSubmit(result: Extract<ExecuteResult, { kind: "confirmed" | "uncertain" }>): NewEvent {
  const claim = result.kind === "confirmed" ? { orderId: cleanText(String(result.order?.id), 120) } : { detail: cleanText(String(result.detail), 300) };
  return { actor: "system", type: "adapter.contract_violation", data: { problem: "reported a submission that commitSubmit had not allowed", claimed: result.kind, ...claim } };
}

/** The row still says `paying`, so `commitSubmit` never let the adapter submit. */
function beforeSubmit(row: PurchaseRow, run: Run, gate: Gate): Change {
  const { purchase } = row;
  const result = run.settled?.kind === "value" ? run.settled.value : null;
  if (purchase.payer === "owner" && result !== null && result.kind !== "failed" && gate.halt === null) return ownerPays(purchase, result, gate);
  if (result?.kind === "confirmed" || result?.kind === "uncertain") {
    // The adapter says it submitted without permission. Believe that something may have been sent, not what came of it.
    return { to: "submitted", data: { assumed: true }, events: [unpermittedSubmit(result)] };
  }
  if (gate.halt !== null) return failed(gate.halt);
  if (run.aborted === "stopped") return failed(interrupted());
  if (run.aborted === "timeout") return failed({ code: "CHECKOUT_TIMEOUT", message: "The checkout took too long and was stopped before the payment was submitted." });
  if (result?.kind === "failed") return failed(cleanFailure(result.failure, purchase));
  // Once revealed, the card may already back the checkout that the owner is about to finish.
  if (result?.kind === "handoff") return handedOff(cleanHandoff(result.handoff, purchase), { releaseSpend: purchase.card === null });
  const error = run.settled?.kind === "threw" ? run.settled.error : new Error("unreadable result");
  if (error instanceof CheckoutHalt) return failed(cleanFailure(error.failure, purchase));
  return failed(
    { code: "INTERNAL", message: "The checkout adapter failed before the payment was submitted. Nothing was charged." },
    { events: [{ actor: "system", type: "adapter.error", data: { step: "execute", ...describeError(error, purchase.card !== null) } }] },
  );
}

/** Without a card, the only way on is the merchant's own page, for a checkout that was compared with the approval. */
function ownerPays(purchase: Purchase, result: Exclude<ExecuteResult, { kind: "failed" }>, gate: Gate): Change {
  if (result.kind === "handoff") {
    const handoff = cleanHandoff(result.handoff, purchase);
    if (handoff.reason === "OWNER_PAYMENT" && gate.handoffConfirmed && handoff.continueUrl?.startsWith("https://")) return handedOff(handoff);
  }
  const failure: Failure = { code: "INTERNAL", message: "The checkout was not handed over in the way it has to be, so BrowserNet stopped. Nothing was charged." };
  return failed(failure, { events: result.kind === "handoff" ? [] : [unpermittedSubmit(result)] });
}

/** The row says `submitted`. Only a clear answer settles it here; everything else is left to reconciliation. */
function afterSubmit(row: PurchaseRow, run: Run, gate: Gate, merchant: Merchant): Change {
  const { purchase } = row;
  const uncertain = (data: Record<string, unknown>): Change => ({ events: [{ actor: "system", type: "payment.outcome_uncertain", data }] });

  if (run.settled?.kind !== "value") {
    if (run.settled === null) return uncertain({ why: "the adapter did not stop when told to", aborted: run.aborted });
    return uncertain({ why: "the adapter threw", aborted: run.aborted, ...describeError(run.settled.error, true) });
  }
  const result = run.settled.value;
  if (!gate.committed && (result.kind === "confirmed" || result.kind === "uncertain")) return { events: [unpermittedSubmit(result)] };
  if (result.kind === "confirmed") {
    const order = cleanOrder(result.order, purchase, merchant);
    return order === null ? uncertain({ why: "the reported order could not be read" }) : ordered(order, purchase, "execute");
  }
  // An answer given after the abort, or by an adapter that was refused the submit, is not the merchant's.
  const trusted = run.aborted === null && gate.committed;
  if (result.kind === "failed") {
    const failure = cleanFailure(result.failure, purchase);
    if (trusted && isMerchantAnswer(failure)) return failed(failure, { actor: "merchant" });
    return uncertain({ why: "the adapter reported a failure that is not a merchant's answer", aborted: run.aborted, code: failure.code });
  }
  if (result.kind === "handoff" && trusted) return handedOff(cleanHandoff(result.handoff, purchase), { actor: "merchant" });
  return uncertain({ why: "the adapter could not tell", aborted: run.aborted, detail: result.kind === "uncertain" ? cleanText(String(result.detail), 300) : result.kind });
}
