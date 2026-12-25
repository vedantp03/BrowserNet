import {
  isCancellable,
  isPlayMoney,
  MerchantSchema,
  PurchaseRequestSchema,
  PurchaseStateSchema,
  quoteHash,
  ServiceError,
  sha256Canonical,
  type Actor,
  type Approval,
  type Buyer,
  type Failure,
  type FailureCode,
  type Merchant,
  type Order,
  type Purchase,
  type PurchaseService,
  type PurchaseState,
  type RouteAdapter,
  type RouteKind,
  type StoreAccount,
  type WalletAdapter,
  untilAborted,
} from "@browsernet/contracts";
import { z } from "zod";
import { runBounded, sleep } from "./async.ts";
import { verifyChain } from "./audit.ts";
import { holderOf } from "./claims.ts";
import { pay } from "./executor.ts";
import { newApprovalId, newPurchaseId } from "./ids.ts";
import { createKernel, isIn } from "./kernel.ts";
import { summarize } from "./metrics.ts";
import { failed, ordered } from "./outcomes.ts";
import { allowsMerchant, DAY_MS, overCap, validatePolicy, type OwnerPolicy } from "./policy.ts";
import { leaveHold, quoteDraft } from "./quoter.ts";
import { lookOnce, reconcile, watch } from "./reconciler.ts";
import { AgentLimitError, type PurchaseRow, type Store } from "./store.ts";
import { cleanText, describeError, hasCardNumber } from "./text.ts";
import { resolveTiming, type Timing } from "./timing.ts";

export interface PurchaseServiceDeps {
  store: Store;
  merchants: Merchant[];
  /** Merchants that are not registered. Must depend on the ID alone, so that a restart finds the same one. */
  findMerchant?: (id: string) => Merchant | null;
  routes: Partial<Record<RouteKind, RouteAdapter>>;
  wallet: WalletAdapter;
  /** The account that the stores learn the owner's address from. A purchase waits while it is not ready. */
  account?: Pick<StoreAccount, "status" | "onChange"> | null;
  owner: { id: string; buyer: Buyer };
  policy: OwnerPolicy;
  timing?: Partial<Timing>;
  clock?: () => Date;
}

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
/** Catches changes made by another process; changes made here wake waiters at once. */
const WAIT_DATABASE_CHECK_MS = 1_000;
const EXPIRY_CHECK_MS = 1_000;
const CANCEL_ATTEMPTS = 3;
const CANCEL_TIMEOUT_MS = 15_000;
const CANCEL_TIMEOUT_AT_STOP_MS = 3_000;
/** How long an owner who calls off a purchase waits for the merchant to say whether it was paid. */
const LAST_LOOK_MS = 10_000;
const HOUR_MS = 60 * 60_000;
/** For these, `observed` is BrowserNet's own comparison. Everything else quotes the merchant, who may repeat the owner's address. */
const COMPARED: ReadonlySet<FailureCode> = new Set(["TOTAL_MISMATCH", "ITEM_MISMATCH", "OVER_CAP", "MERCHANT_NOT_ALLOWED"]);
const STEP_RETRY_FIRST_MS = 100;
const STEP_RETRY_MAX_MS = 5_000;

const IdempotencyKeySchema = z.string().trim().min(1).max(255);

/** A purchase being worked on in this process. */
interface Work {
  /** Set when something happened that the running step may not have seen. */
  again: boolean;
  /** Interrupts a step that is safe to interrupt, after a decline or cancel. */
  interrupt: AbortController;
}

export function createPurchaseService(deps: PurchaseServiceDeps): PurchaseService {
  validatePolicy(deps.policy);
  const merchants = z.array(MerchantSchema).parse(deps.merchants);
  if (new Set(merchants.map((merchant) => merchant.id)).size !== merchants.length) throw new Error("merchant IDs must be unique");
  const { store, policy, owner } = deps;
  const timing = resolveTiming(deps.timing);
  const clock = deps.clock ?? (() => new Date());

  let stopping = new AbortController();
  let starting: Promise<void> | null = null;
  let running = false;
  let unfollowAccount: (() => void) | undefined;
  const active = new Map<string, Work>();
  const tasks = new Set<Promise<void>>();

  const kernel = createKernel({ ...deps, merchants, timing, clock, stopping: () => stopping.signal, wake: (id) => wake(id), doubt: (id) => track(lookAgain(id)) });

  function track(task: Promise<void>): void {
    const tracked = task.finally(() => tasks.delete(tracked));
    tasks.add(tracked);
  }

  /** Makes sure one worker in this process is looking at the purchase, and that it looks again. */
  function wake(id: string): void {
    const work = active.get(id);
    if (work !== undefined) {
      work.again = true;
      return;
    }
    if (!running) return;
    active.set(id, { again: false, interrupt: new AbortController() });
    track(drive(id));
  }

  /** After a write that failed. If it went through all the same, nobody has heard of it, and nothing goes on by itself. */
  async function lookAgain(id: string): Promise<void> {
    for (let delay = STEP_RETRY_FIRST_MS; !stopping.signal.aborted && !store.closed; delay = Math.min(delay * 2, STEP_RETRY_MAX_MS)) {
      await sleep(delay, stopping.signal);
      try {
        if ((await store.get(id)) === null) return;
        kernel.changed(id);
        return wake(id);
      } catch (error) {
        kernel.report("could not look at a purchase again, trying again", error);
      }
    }
  }

  /**
   * Moves one purchase along until it needs somebody else. It acts only on the stored state, which is
   * why the same function also recovers work after a restart.
   */
  async function drive(id: string): Promise<void> {
    let retryDelay = STEP_RETRY_FIRST_MS;
    while (!stopping.signal.aborted && !store.closed) {
      const work: Work = { again: false, interrupt: new AbortController() };
      active.set(id, work);
      try {
        const row = await store.get(id);
        if (row === null) break;
        const more = await step(row, AbortSignal.any([stopping.signal, work.interrupt.signal]));
        retryDelay = STEP_RETRY_FIRST_MS;
        // No await between this check and the delete below, so a wake() in between cannot be lost.
        if (!more && !work.again) break;
      } catch (error) {
        kernel.report("a purchase step failed, trying again", error);
        await sleep(retryDelay, stopping.signal);
        retryDelay = Math.min(retryDelay * 2, STEP_RETRY_MAX_MS);
      }
    }
    active.delete(id);
    if (stopping.signal.aborted) await releaseAtStop(id);
  }

  /** A checkout that the stop itself interrupted should not leave its card usable until the next start. */
  async function releaseAtStop(id: string): Promise<void> {
    if (store.closed) return;
    try {
      const row = await store.get(id);
      if (row?.spendReleaseDue) await releaseSpend(row);
    } catch (error) {
      kernel.report("could not cancel a spend while stopping", error);
    }
  }

  /** One step. True when the purchase should be looked at again right away. */
  async function step(row: PurchaseRow, stop: AbortSignal): Promise<boolean> {
    const { id, state } = row.purchase;
    switch (state) {
      case "draft":
        await quoteDraft(kernel, row, stop);
        return true;
      case "on_hold":
        return leaveHold(kernel, row, stop);
      case "quoted":
        await kernel.persist(id, (current) => (isIn(current, "quoted") ? { to: "awaiting_approval" } : null));
        return true;
      case "approved":
        await pay(kernel, row, stop);
        return true;
      case "submitted":
        await reconcile(kernel, row);
        return true;
      case "awaiting_approval":
      // Only `pay` executes, and it comes back after the purchase has left `paying`. Finding one here
      // means that another process has it, or that this one could not record how it ended.
      case "paying":
        return false;
      default:
        if (row.spendReleaseDue) await releaseSpend(row);
        await watch(kernel, row);
        if (!row.spendReleaseDue) {
          // The merchant can have said meanwhile that there is no order.
          const latest = await store.get(id);
          if (latest?.spendReleaseDue) await releaseSpend(latest);
        }
        return false;
    }
  }

  /** Cancels a spend that will not be used. When the wallet cannot be reached, the next start tries again. */
  async function releaseSpend({ purchase: { id }, spendId }: PurchaseRow): Promise<void> {
    if (spendId === null) return;
    for (let attempt = 1; attempt <= CANCEL_ATTEMPTS; attempt++) {
      const run = await runBounded(() => deps.wallet.cancel(spendId), {
        timeoutMs: stopping.signal.aborted ? CANCEL_TIMEOUT_AT_STOP_MS : CANCEL_TIMEOUT_MS,
        graceMs: 0,
        stop: new AbortController().signal,
      });
      if (run.settled?.kind === "value") {
        await kernel.persist(id, (current) =>
          current.spendReleaseDue ? { releaseSpend: false, events: [{ actor: "wallet", type: "wallet.spend_cancelled", data: { spendId: cleanText(spendId, 200) } }] } : null,
        );
        return;
      }
      if (attempt === CANCEL_ATTEMPTS || stopping.signal.aborted) {
        const why = run.settled === null ? { error: "timeout" } : describeError(run.settled.error, true);
        await kernel.record(id, [{ actor: "wallet", type: "wallet.cancel_failed", data: { spendId: cleanText(spendId, 200), ...why } }]);
        return;
      }
      await sleep(timing.walletPollMs, stopping.signal);
    }
  }

  /** Every purchase that waited for the account goes on by itself. */
  async function accountChanged(): Promise<void> {
    if (deps.account == null) return;
    const { signal } = stopping;
    try {
      if ((await untilAborted(deps.account.status(), signal)).state !== "connected") return;
      for (const { purchase } of await store.list({ states: ["on_hold"], limit: MAX_LIST_LIMIT })) await tryAgain(purchase.id, "system");
    } catch (error) {
      if (!signal.aborted) kernel.report("could not go on with what waited for the account", error);
    }
  }

  async function tryAgain(id: string, actor: "owner" | "system"): Promise<Purchase> {
    const { row } = await kernel.advance(id, (current) => (isIn(current, "on_hold") ? { to: "draft", actor } : null));
    wake(id);
    return row.purchase;
  }

  async function expireQuotes(): Promise<void> {
    /** Whether anything waits for the owner. There can be hundreds of services, and most of them have nothing to look at. */
    let isWaiting = true;
    const unsubscribe = kernel.subscribeAll(() => void (isWaiting = true));
    stopping.signal.addEventListener("abort", unsubscribe, { once: true });
    while (!stopping.signal.aborted && !store.closed) {
      if (!isWaiting) {
        await sleep(EXPIRY_CHECK_MS, stopping.signal);
        continue;
      }
      isWaiting = false;
      try {
        for (const id of await store.expiredQuotes(kernel.now())) {
          await kernel.advance(id, (current) => (isIn(current, "awaiting_approval") && quoteExpired(current) ? failed(quoteExpiredFailure()) : null));
        }
        for (const id of await store.oldHolds(new Date(clock().getTime() - timing.holdTtlMs).toISOString())) {
          await kernel.advance(id, (current) =>
            isIn(current, "on_hold") ? failed({ code: "ACCOUNT_NOT_READY", message: current.purchase.hold?.message ?? "Your account was not ready in time." }) : null,
          );
        }
        if ((await store.list({ states: ["awaiting_approval", "on_hold"], limit: 1 })).length > 0) isWaiting = true;
      } catch (error) {
        isWaiting = true;
        kernel.report("could not expire old quotes", error);
      }
      await sleep(EXPIRY_CHECK_MS, stopping.signal);
    }
  }

  function quoteExpired(row: PurchaseRow): boolean {
    return row.purchase.quote !== null && clock().getTime() >= Date.parse(row.purchase.quote.expiresAt);
  }

  function quoteExpiredFailure(): Failure {
    return { code: "QUOTE_EXPIRED", message: "The quote expired before the owner approved it." };
  }

  async function recover(): Promise<void> {
    const since = (): string => new Date(clock().getTime() - timing.orderWatchForMs).toISOString();
    // Before any work starts here, a purchase in `paying` can only be left over from a process that died.
    for (const { id, state } of await store.unfinished(since())) {
      if (state !== "paying") continue;
      await kernel.persist(id, (current) =>
        isIn(current, "paying")
          ? failed({ code: "CHECKOUT_INTERRUPTED", message: "BrowserNet stopped during the checkout, before the payment was submitted. Nothing was charged." })
          : null,
      );
    }
    running = true;
    for (const { id } of await store.unfinished(since())) wake(id);
    track(expireQuotes());
  }

  /** The owner of somebody else's purchases is nobody here. */
  const isOwner = (actor: Actor): boolean => actor.kind === "owner" && actor.id === owner.id;

  /** The purchase, if this actor may know that it exists. */
  async function visible(actor: Actor, id: string): Promise<PurchaseRow> {
    const row = await store.get(String(id));
    if (row === null || (!isOwner(actor) && row.purchase.agentId !== actor.id)) throw new ServiceError("NOT_FOUND", "There is no such purchase.");
    return row;
  }

  /**
   * What an agent may see: nothing about other agents' purchases or the owner's other orders, and neither
   * the owner's address nor a link that would open the checkout, the order or the parcel. That
   * holds for play money too, because its checkouts are at real stores and carry the owner's real address.
   * How often a merchant cancels counts everybody's orders, because it says something about the merchant only.
   */
  function shownTo(actor: Actor, purchase: Purchase): Purchase {
    if (isOwner(actor)) return purchase;
    const cautions = purchase.cautions.filter((caution) => caution.code !== "SIMILAR_PURCHASE" || caution.agentId === actor.id);
    return {
      ...purchase,
      cautions,
      review: null,
      candidates: [],
      order: purchase.order === null ? null : orderShownTo(actor, purchase.order),
      handoff: purchase.handoff === null ? null : withoutLink(purchase.handoff),
      failure: purchase.failure === null ? null : failureShown(purchase.failure),
    };
  }

  function failureShown(failure: Failure): Failure {
    if (COMPARED.has(failure.code)) return withoutLink(failure);
    const { observed: _, ...rest } = withoutLink(failure);
    return rest;
  }

  function withoutLink<T extends { continueUrl?: string }>({ continueUrl: _, ...rest }: T): Omit<T, "continueUrl"> {
    return rest;
  }

  function orderShownTo(actor: Actor, order: Order): Order {
    if (isOwner(actor)) return order;
    const { shipment, ...rest } = order;
    const { trackingUrl: _, ...parcel } = shipment ?? {};
    return { ...rest, permalinkUrl: new URL(order.permalinkUrl).origin, ...(shipment === undefined ? {} : { shipment: { ...parcel, status: shipment.status } }) };
  }

  function requireOwner(actor: Actor): void {
    if (!isOwner(actor)) throw new ServiceError("FORBIDDEN", "Only the owner can do this.");
  }

  function wrongState(action: string, state: PurchaseState): ServiceError {
    return new ServiceError("WRONG_STATE", `This purchase cannot be ${action} because it is ${state.replaceAll("_", " ")}.`);
  }

  async function abandon(actor: Actor, id: string, action: "declined" | "cancelled", allowed: (purchase: Purchase) => boolean): Promise<Purchase> {
    const { row, changed } = await kernel.advance(id, (current) => (allowed(current.purchase) ? { to: "abandoned", actor: actor.kind, data: { action } } : null));
    if (!changed) throw wrongState(action, row.purchase.state);
    active.get(id)?.interrupt.abort();
    wake(id);
    return shownTo(actor, row.purchase);
  }

  return {
    async start() {
      starting ??= (async () => {
        stopping = new AbortController();
        // Before the look at what is on hold, so that a change in between is not missed.
        unfollowAccount ??= deps.account?.onChange(() => {
          if (running) track(accountChanged());
        });
        await recover();
      })();
      try {
        await starting;
      } catch (error) {
        starting = null;
        running = false;
        unfollowAccount?.();
        unfollowAccount = undefined;
        throw error;
      }
    },

    async stop() {
      stopping.abort();
      // A start() still under way must not switch things on again after this.
      await starting?.catch(() => undefined);
      starting = null;
      running = false;
      unfollowAccount?.();
      unfollowAccount = undefined;
      while (tasks.size > 0) await Promise.allSettled(tasks);
    },

    merchants: () => structuredClone(merchants),

    async requestPurchase(actor, request, idempotencyKey) {
      if (actor.kind !== "agent") throw new ServiceError("FORBIDDEN", "Only an agent can request a purchase.");
      const parsed = PurchaseRequestSchema.safeParse(request);
      if (!parsed.success) throw new ServiceError("INVALID_REQUEST", z.prettifyError(parsed.error).slice(0, 500));
      const key = IdempotencyKeySchema.safeParse(idempotencyKey);
      if (!key.success) throw new ServiceError("INVALID_REQUEST", "The idempotency key must have 1 to 255 characters.");
      const merchant = kernel.merchant(parsed.data.merchantId);
      if (merchant === null) throw new ServiceError("INVALID_REQUEST", "There is no merchant with this ID.");
      if (hasCardNumber(parsed.data.sku) || hasCardNumber(parsed.data.reason) || hasCardNumber(String(parsed.data.maxTotal))) {
        throw new ServiceError("INVALID_REQUEST", "The request contains what looks like a card number.");
      }
      const reason = cleanText(parsed.data.reason, 500);
      if (reason === "") throw new ServiceError("INVALID_REQUEST", "The reason must contain readable text.");

      const at = kernel.now();
      const purchase: Purchase = {
        id: newPurchaseId(),
        agentId: actor.id,
        ownerId: owner.id,
        state: "draft",
        request: { ...parsed.data, reason },
        merchantName: merchant.name,
        payer: merchant.payer,
        hold: null,
        listing: null,
        store: null,
        quote: null,
        quoteHash: null,
        approval: null,
        walletApprovalUrl: null,
        walletMaxCharge: null,
        card: null,
        order: null,
        orderCheckedAt: null,
        candidates: [],
        payableSince: null,
        payableUntil: null,
        cautions: [],
        review: null,
        failure: null,
        handoff: null,
        createdAt: at,
        updatedAt: at,
        submittedAt: null,
        settledAt: null,
      };
      const requestHash = sha256Canonical(parsed.data);
      const { maxWaitingPerAgent: waiting, maxRequestsPerHour: perHour } = policy;
      const limits = { waiting, recent: perHour === undefined ? undefined : { count: perHour, since: new Date(Date.parse(at) - HOUR_MS).toISOString() } };
      const { row, created } = await store.insert({ purchase, requestHash, idempotencyHash: sha256Canonical(key.data) }, limits).catch((error: unknown) => {
        if (!(error instanceof AgentLimitError)) {
          kernel.doubt(purchase.id);
          throw error;
        }
        if (error.limit === "recent") throw new ServiceError("TOO_MANY_REQUESTS", "This agent has requested as many purchases in the last hour as it may.");
        throw new ServiceError("TOO_MANY_WAITING", "Too many purchases are already waiting for the owner, who has to decide on some of them first.");
      });
      if (row.requestHash !== requestHash) throw new ServiceError("IDEMPOTENCY_CONFLICT", "This idempotency key was already used for a different request.");
      if (created) wake(row.purchase.id);
      return shownTo(actor, row.purchase);
    },

    async getPurchase(actor, id) {
      return shownTo(actor, (await visible(actor, id)).purchase);
    },

    async listPurchases(actor, filter = {}) {
      const states = z.array(PurchaseStateSchema).optional().safeParse(filter.states);
      const limit = z.number().int().min(1).default(DEFAULT_LIST_LIMIT).safeParse(filter.limit);
      if (!states.success || !limit.success) throw new ServiceError("INVALID_REQUEST", "The filter is not valid.");
      const rows = await store.list({
        limit: Math.min(limit.data, MAX_LIST_LIMIT),
        ...(isOwner(actor) ? {} : { agentId: actor.id }),
        ...(states.data === undefined ? {} : { states: [...new Set(states.data)] }),
      });
      return rows.map((row) => shownTo(actor, row.purchase));
    },

    async retry(actor, id) {
      requireOwner(actor);
      await visible(actor, id);
      return tryAgain(id, "owner");
    },

    async approve(actor, id, approvedHash) {
      requireOwner(actor);
      for (;;) {
        const seen = await visible(actor, id);
        const { state, quote, request } = seen.purchase;
        if (state !== "awaiting_approval" || quote === null) throw wrongState("approved", state);
        // Recomputed, so that the approval covers the quote as stored and not a hash stored beside it.
        const hash = quoteHash(quote);
        if (approvedHash !== hash) throw new ServiceError("QUOTE_CHANGED", "The quote has changed. Review the current one before approving.");

        const now = clock();
        const approval: Approval = {
          id: newApprovalId(),
          quoteHash: hash,
          merchantId: request.merchantId,
          total: quote.totals.total,
          currency: quote.currency,
          approvedBy: owner.id,
          approvedAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + timing.approvalTtlMs).toISOString(),
        };
        const blocked = (spent: number): Failure | null => {
          if (now.getTime() >= Date.parse(quote.expiresAt)) return quoteExpiredFailure();
          const merchant = kernel.merchant(request.merchantId);
          if (merchant === null || !allowsMerchant(policy, merchant)) return { code: "MERCHANT_NOT_ALLOWED", message: "The owner no longer allows purchases from this merchant." };
          if (quote.currency !== policy.currency) return { code: "TOTAL_MISMATCH", message: "The owner's limits are in another currency by now.", expected: policy.currency, observed: quote.currency };
          return overCap(approval.total, spent, policy);
        };
        const row = await store.applyApproval(
          seen,
          (spent) => {
            const failure = blocked(spent);
            if (failure !== null) return failed(failure);
            const { total, currency, expiresAt } = approval;
            return { to: "approved", actor: "owner", fields: { approval }, data: { approvalId: approval.id, quoteHash: hash, total, currency, expiresAt } };
          },
          policy.currency,
          new Date(now.getTime() - DAY_MS).toISOString(),
          now.toISOString(),
        ).catch((error: unknown) => {
          kernel.doubt(id);
          throw error;
        });
        if (row === null) continue;
        kernel.changed(id);
        wake(id);
        if (row.purchase.failure !== null) throw new ServiceError("WRONG_STATE", `Not approved. ${row.purchase.failure.message}`);
        return row.purchase;
      }
    },

    async decline(actor, id) {
      requireOwner(actor);
      await visible(actor, id);
      return abandon(actor, id, "declined", ({ state }) => state === "awaiting_approval");
    },

    async cancel(actor, id) {
      const row = await visible(actor, id);
      const isTheirs = ({ state, payer }: Purchase): boolean => isOwner(actor) && state === "handed_off" && payer === "owner";
      if (isTheirs(row.purchase) && (await lookOnce(kernel, row, LAST_LOOK_MS)).purchase.order !== null) {
        throw new ServiceError("WRONG_STATE", "The store has an order for this purchase, so it was not called off. To stop it, cancel the order at the store.");
      }
      return abandon(actor, id, "cancelled", (purchase) => isCancellable(purchase.state) || isTheirs(purchase));
    },

    async claimOrder(actor, id, orderId) {
      requireOwner(actor);
      await visible(actor, id);
      const { row, changed } = await kernel.claim(id, ({ purchase }, others) => {
        const chosen = purchase.candidates.find(({ order }) => order.id === orderId);
        if (purchase.state !== "handed_off" || chosen === undefined || holderOf(chosen.order, others) !== undefined) return null;
        return { ...ordered(chosen.order, purchase, "owner"), actor: "owner" };
      });
      // The second of two clicks finds what the first one did.
      if (!changed && row.purchase.order?.id !== orderId) throw new ServiceError("WRONG_STATE", "This order can no longer be chosen for this purchase. Look at the current choices.");
      wake(id);
      return row.purchase;
    },

    async receipt(actor, id) {
      const { purchase, confirmedAt, auditHead } = await visible(actor, id);
      const { order, quote, approval } = purchase;
      const settledAt = confirmedAt ?? purchase.settledAt;
      if (order === null || quote === null || approval === null || settledAt === null) {
        throw new ServiceError("WRONG_STATE", "There is no receipt because no order has been confirmed.");
      }
      return {
        purchaseId: purchase.id,
        merchantId: purchase.request.merchantId,
        merchantName: purchase.merchantName,
        order: orderShownTo(actor, order),
        lines: quote.lines,
        totals: quote.totals,
        currency: quote.currency,
        card: isPlayMoney(purchase) ? null : purchase.card,
        isPlayMoney: isPlayMoney(purchase),
        approvedBy: approval.approvedBy,
        approvedAt: approval.approvedAt,
        confirmedAt: settledAt,
        auditHead: auditHead.hash,
      };
    },

    async audit(actor, id) {
      requireOwner(actor);
      const found = await store.events(String(id));
      if (found === null) throw new ServiceError("NOT_FOUND", "There is no such purchase.");
      return { events: found.events, intact: found.complete && verifyChain(found.row.purchase, found.events, found.row.auditHead) };
    },

    async metrics(actor) {
      requireOwner(actor);
      const { states, medianApprovalToConfirmedMs } = await store.counts();
      return summarize(states, medianApprovalToConfirmedMs);
    },

    async checkNow(actor, id) {
      requireOwner(actor);
      const { purchase } = await visible(actor, id);
      kernel.hurry.get(purchase.id)?.();
      return purchase;
    },

    onChange(actor, listener) {
      requireOwner(actor);
      return kernel.subscribeAll(listener);
    },

    async waitForChange(actor, id, whileIn, timeoutMs) {
      const deadline = performance.now() + (Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 0);
      const stopSignal = stopping.signal;
      for (;;) {
        // Subscribed before the read, so that a change right after it still ends the sleep.
        const changed = new AbortController();
        const unsubscribe = kernel.subscribe(String(id), () => changed.abort());
        try {
          const { purchase } = await visible(actor, id);
          const remaining = deadline - performance.now();
          if (!whileIn.includes(purchase.state) || remaining <= 0 || stopSignal.aborted) return shownTo(actor, purchase);
          await sleep(Math.min(remaining, WAIT_DATABASE_CHECK_MS), AbortSignal.any([changed.signal, stopSignal]));
        } finally {
          unsubscribe();
        }
      }
    },
  };
}
