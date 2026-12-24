import { join } from "node:path";
import type { ExecuteResult, Purchase, PurchaseState, QuoteResult } from "@browsernet/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { sleep } from "../src/async.ts";
import { openPgliteStore } from "../src/index.ts";
import type { Change } from "../src/store.ts";
import { DEFAULT_TIMING } from "../src/timing.ts";
import {
  ask,
  askAndApprove,
  askAndQuote,
  auditOf,
  cleanUp,
  eventually,
  FakeAccount,
  FakeRoute,
  FakeWallet,
  gate,
  harness,
  type HarnessOptions,
  interceptStore,
  memoryStore,
  never,
  observedCheckout,
  onCleanUp,
  orderFor,
  owner,
  quoteFor,
  reach,
  submitting,
  tempDir,
  type Execute,
  type Harness,
} from "./fakes.ts";

afterEach(cleanUp);

interface Machine {
  /** Starts a service on the machine's database. */
  boot(options?: HarnessOptions): Promise<Harness>;
  /** Cuts the running service off from its database at once, as a dying process would. It is never stopped. */
  crash(): Promise<void>;
}

async function machine(): Promise<Machine> {
  const dataDir = join(await tempDir(), "db");
  let current: Harness | null = null;
  onCleanUp(async () => {
    await current?.service.stop();
    await current?.store.close();
  });
  return {
    async crash() {
      const dying = current;
      current = null;
      await dying?.store.close();
    },
    async boot(options = {}) {
      current = await harness({ ...options, store: await openPgliteStore({ dataDir }), neverStopped: true });
      return current;
    },
  };
}

async function intact(service: Harness["service"], { id }: Purchase): Promise<string[]> {
  const { types, intact: whole } = await auditOf(service, id);
  expect(whole).toBe(true);
  return types;
}

describe("after a crash", () => {
  it("quotes a draft again", async () => {
    const { boot, crash } = await machine();
    const quoting = gate();
    const first = await boot({ script: { quote: () => (quoting.open(), never()) } });
    const { id } = await ask(first.service);
    await quoting.opened;
    await crash();

    const second = await boot();
    await reach(second.service, id, "awaiting_approval");
    expect(second.route.quotes).toEqual([id]);
  });

  it("moves `quoted` on to the owner without quoting again", async () => {
    const { boot, crash } = await machine();
    const first = await boot();
    const reached = gate();
    const apply = first.store.apply.bind(first.store);
    // The process dies exactly between the two transitions.
    first.store.apply = async (row, change, at) => (change.to === "awaiting_approval" ? (reached.open(), never()) : apply(row, change, at));
    const { id } = await ask(first.service);
    await reached.opened;
    expect((await first.service.getPurchase(owner, id)).state).toBe("quoted");
    await crash();

    const second = await boot();
    const purchase = await reach(second.service, id, "awaiting_approval");
    expect(purchase.quoteHash).toHaveLength(64);
    expect(second.route.quotes).toEqual([]);
  });

  it("still knows a purchase that waits for the owner", async () => {
    const { boot, crash } = await machine();
    const { id, quoteHash } = await askAndQuote((await boot()).service);
    await crash();
    const second = await boot();
    await second.service.approve(owner, id, quoteHash);
    await reach(second.service, id, "confirmed");
    expect(second.route.executes).toEqual([id]);
  });

  it("carries on with an approved purchase, using the same spend", async () => {
    const { boot, crash } = await machine();
    const wallet = new FakeWallet();
    wallet.initial = "pending";
    const first = await boot({ wallet });
    const { id } = await askAndApprove(first.service);
    await eventually(async () => (await first.service.getPurchase(owner, id)).walletApprovalUrl !== null, "the spend is stored");
    await crash();

    wallet.setAll("approved");
    const second = await boot({ wallet });
    await reach(second.service, id, "confirmed");
    expect(wallet.spends.size).toBe(1);
    expect(new Set(wallet.requests.map((request) => request.idempotencyKey)).size).toBe(1);
    expect(first.route.executes).toEqual([]);
    expect(second.route.executes).toEqual([id]);
  });

  it("does not carry on when the approval expired in the meantime", async () => {
    const { boot, crash } = await machine();
    const wallet = new FakeWallet();
    wallet.initial = "pending";
    const first = await boot({ wallet });
    const { id } = await askAndApprove(first.service);
    await eventually(async () => (await first.service.getPurchase(owner, id)).walletApprovalUrl !== null, "the spend is stored");
    await crash();

    wallet.setAll("approved");
    const second = await boot({ wallet, clock: () => new Date(Date.now() + DEFAULT_TIMING.approvalTtlMs + 60_000) });
    expect((await reach(second.service, id, "failed")).failure?.code).toBe("APPROVAL_EXPIRED");
    expect(second.route.executes).toEqual([]);
    await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
  });

  it("fails a purchase that was paying, cancels its spend, and never executes it again", async () => {
    const { boot, crash } = await machine();
    const wallet = new FakeWallet();
    const release = gate();
    const paying = gate();
    let late: Promise<unknown> = Promise.resolve();
    const execute: Execute = async (_ctx, hooks, { submit, routeState }) => {
      await hooks.authorizePayment(observedCheckout());
      paying.open();
      await release.opened;
      late = hooks.commitSubmit(observedCheckout(), routeState).then(submit);
      await late;
      return { kind: "confirmed", order: orderFor() };
    };
    const first = await boot({ wallet, script: { execute } });
    const { id } = await askAndApprove(first.service);
    await paying.opened;
    await crash();

    const second = await boot({ wallet });
    // Settled by the time start() resolves, so nobody ever sees it as still paying.
    const purchase = await second.service.getPurchase(owner, id);
    expect(purchase).toMatchObject({ state: "failed", failure: { code: "CHECKOUT_INTERRUPTED" }, submittedAt: null });
    await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
    expect(second.route.executes).toEqual([]);
    expect(second.route.inspects).toEqual([]);

    release.open();
    await eventually(async () => late.then(() => false, () => true), "the dead service is refused");
    expect(first.route.submits).toEqual([]);
    await intact(second.service, purchase);
  });

  it.each([
    ["the order", "confirmed"],
    ["a conclusive none", "failed"],
    ["silence", "handed_off"],
  ] as const)("looks up a submitted purchase, finds %s, and never executes it again", async (_name, state) => {
    const { boot, crash } = await machine();
    const wallet = new FakeWallet();
    const submitted = gate();
    const first = await boot({ wallet, script: { execute: submitting(() => (submitted.open(), never<ExecuteResult>())) } });
    const { id } = await askAndApprove(first.service);
    await submitted.opened;
    await crash();

    const second = await boot({
      wallet,
      script: { inspect: () => (state === "confirmed" ? { kind: "order", order: orderFor() } : { kind: "none", conclusive: state === "failed", detail: "looked" }) },
      timing: { reconcileDeadlineMs: state === "handed_off" ? 30 : 10_000 },
    });
    const purchase = await reach(second.service, id, state);
    expect(second.route.executes).toEqual([]);
    expect(second.route.inspects[0]).toEqual({ purchaseId: id, routeState: { sessionId: "sess_1", attempt: "a" } });
    expect(purchase.submittedAt).not.toBeNull();
    if (state === "failed") await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
    else expect(wallet.cancelled).toEqual([]);
    await intact(second.service, purchase);
  });

  it("goes back to handed-off and recently confirmed purchases", async () => {
    const { boot, crash } = await machine();
    const first = await boot({ script: { execute: submitting(() => ({ kind: "uncertain", detail: "lost" })), inspect: () => ({ kind: "none", conclusive: false, detail: "?" }) }, timing: { reconcileDeadlineMs: 15 } });
    const lost = await askAndApprove(first.service);
    await reach(first.service, lost.id, "handed_off");
    first.route.script = {};
    const second = await askAndApprove(first.service);
    await reach(first.service, second.id, "confirmed");
    await reach(first.service, lost.id, "confirmed");
    await crash();

    const later = await boot({ script: { inspect: () => ({ kind: "order", order: orderFor({ status: "cancelled", refunded: 5036 }) }) } });
    await reach(later.service, lost.id, "cancelled");
    await reach(later.service, second.id, "cancelled");
    expect(later.route.executes).toEqual([]);
  });

  it("still sees the refund of an order that was already cancelled when it was found", async () => {
    const { boot, crash } = await machine();
    const cancelledOrder = (refunded: number) => ({ kind: "order" as const, order: orderFor({ status: "cancelled", refunded }) });
    const first = await boot({ script: { execute: submitting(() => ({ kind: "uncertain", detail: "lost" })), inspect: () => cancelledOrder(0) } });
    const { id } = await askAndApprove(first.service);
    await reach(first.service, id, "cancelled");
    await crash();

    const second = await boot({ script: { inspect: () => cancelledOrder(5036) } });
    await eventually(async () => (await second.service.getPurchase(owner, id)).order?.refunded === 5036, "the refund is recorded");
    expect(second.route.executes).toEqual([]);
  });

  it("watches an order for as long after its cancellation as it would have without the crash", async () => {
    const { boot, crash } = await machine();
    let now = Date.now();
    const clock = () => new Date(now);
    const first = await boot({ clock });
    const { id } = await askAndApprove(first.service);
    await reach(first.service, id, "confirmed");
    now += 50_000;
    first.route.script = { inspect: () => ({ kind: "order", order: orderFor({ status: "cancelled" }) }) };
    await reach(first.service, id, "cancelled");
    await crash();

    // Past the watch time of the confirmation, but not of the cancellation.
    now += 20_000;
    const second = await boot({ clock, script: { inspect: () => ({ kind: "order", order: orderFor({ status: "cancelled", refunded: 5036 }) }) } });
    await eventually(async () => (await second.service.getPurchase(owner, id)).order?.refunded === 5036, "the refund is recorded");
  });

  it("cancels a spend whose cancelling was cut short", async () => {
    const { boot, crash } = await machine();
    const wallet = new FakeWallet();
    const cancelling = gate();
    wallet.before.cancel = () => (cancelling.open(), never());
    const first = await boot({ wallet, script: { execute: async () => ({ kind: "failed", failure: { code: "OUT_OF_STOCK", message: "gone" } }) } });
    const { id } = await askAndApprove(first.service);
    await reach(first.service, id, "failed");
    await cancelling.opened;
    await crash();

    wallet.before = {};
    const second = await boot({ wallet });
    await eventually(async () => (await auditOf(second.service, id)).types.includes("wallet.spend_cancelled"), "the spend is cancelled");
    expect(wallet.cancelled).toHaveLength(1);
  });
});

describe("two services on one database", () => {
  it("the first cannot submit what the second declared interrupted", async () => {
    const store = await memoryStore();
    const authorized = gate();
    const release = gate();
    const execute: Execute = async (_ctx, hooks, { submit, routeState }) => {
      await hooks.authorizePayment(observedCheckout());
      authorized.open();
      await release.opened;
      await hooks.commitSubmit(observedCheckout(), routeState);
      submit();
      return { kind: "confirmed", order: orderFor() };
    };
    const first = await harness({ store, script: { execute } });
    const { id } = await askAndApprove(first.service);
    await authorized.opened;
    const second = await harness({ store });
    expect((await second.service.getPurchase(owner, id)).state).toBe("failed");
    release.open();
    await first.service.stop();
    expect(first.route.submits).toEqual([]);
    expect(await second.service.getPurchase(owner, id)).toMatchObject({ state: "failed", failure: { code: "CHECKOUT_INTERRUPTED" } });
  });
});

describe("stop", () => {
  it("is quick and harmless when idle, before start, and when repeated", async () => {
    const { service } = await harness();
    await Promise.all([service.stop(), service.stop()]);
    await service.stop();
    await Promise.all([service.start(), service.start()]);
    const { id } = await askAndQuote(service);
    expect((await service.getPurchase(owner, id)).state).toBe("awaiting_approval");
  });

  it("interrupts a checkout that has not submitted, and releases its spend before it resolves", async () => {
    const authorized = gate();
    const execute: Execute = async (ctx, hooks) => {
      await hooks.authorizePayment(observedCheckout());
      authorized.open();
      return new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    const { service, wallet } = await harness({ script: { execute } });
    const { id } = await askAndApprove(service);
    await authorized.opened;
    await service.stop();
    expect(await service.getPurchase(owner, id)).toMatchObject({ state: "failed", failure: { code: "CHECKOUT_INTERRUPTED" } });
    expect(wallet.cancelled).toHaveLength(1);
  });

  it("lets a submission under way finish", async () => {
    const submitted = gate();
    const answer = gate();
    const { service, route } = await harness({ script: { execute: submitting(async () => (submitted.open(), await answer.opened, { kind: "confirmed", order: orderFor() })) } });
    const { id } = await askAndApprove(service);
    await submitted.opened;
    const stopped = service.stop();
    answer.open();
    await stopped;
    expect((await service.getPurchase(owner, id)).state).toBe("confirmed");
    expect(route.inspects).toEqual([]);
  });

  it("leaves a submission that will not finish for the next start", async () => {
    const submitted = gate();
    const { service, route } = await harness({ script: { execute: submitting(() => (submitted.open(), never<ExecuteResult>())) }, timing: { executeTimeoutMs: 300 } });
    const { id } = await askAndApprove(service);
    await submitted.opened;
    await service.stop();
    expect((await service.getPurchase(owner, id)).state).toBe("submitted");
    expect(route.inspects).toEqual([]);
  });

  it("ends a start that cannot reach the database", async () => {
    const { service, store } = await harness();
    await service.stop();
    const unfinished = store.unfinished.bind(store);
    store.unfinished = async () => [{ id: "pur_gone", state: "paying" }];
    const starting = service.start().then(
      () => "started",
      () => "refused",
    );
    await service.stop();
    expect(await starting).toBe("refused");
    store.unfinished = unfinished;
    await service.start();
    await askAndQuote(service);
  });

  it("survives a database outage while recording the outcome", async () => {
    const store = await memoryStore();
    let outages = 3;
    const flaky = interceptStore(store, {
      apply: async (row, change, at) => {
        if (change.to === "confirmed" && outages > 0) {
          outages -= 1;
          throw new Error("connection refused");
        }
        return store.apply(row, change, at);
      },
    });
    const { service, route } = await harness({ store: flaky, route: new FakeRoute() });
    const { id } = await askAndApprove(service);
    await reach(service, id, "confirmed");
    expect(outages).toBe(0);
    expect(route.executes).toHaveLength(1);
  });
});

describe("a change that was saved although the answer got lost", () => {
  const lost = (): Error => new Error("Connection terminated unexpectedly");

  /** The next change that `isIt` picks is saved, and then fails. */
  async function losing(isIt: (change: Change) => boolean, options: Omit<HarnessOptions, "store"> = {}) {
    const real = await memoryStore();
    let isDue = true;
    const store = interceptStore(real, {
      apply: async (seen, change, at) => {
        const row = await real.apply(seen, change, at);
        if (!isDue || !isIt(change)) return row;
        isDue = false;
        throw lost();
      },
    });
    const heard = new Map<string, Set<PurchaseState>>();
    const { service } = await harness({ ...options, store });
    service.onChange(owner, (id) => void service.getPurchase(owner, id).then(({ state }) => heard.set(id, (heard.get(id) ?? new Set()).add(state)), () => undefined));
    return { service, heard: (id: string) => [...(heard.get(id) ?? [])] };
  }

  it("still asks the owner", async () => {
    const { service, heard } = await losing(({ to }) => to === "awaiting_approval");
    const { id } = await ask(service);
    await eventually(() => heard(id).includes("awaiting_approval"), "news of awaiting_approval");
  });

  it("still tells that a purchase was called off", async () => {
    const { service, heard } = await losing(({ to }) => to === "abandoned");
    const { id } = await askAndQuote(service);
    await expect(service.decline(owner, id)).rejects.toThrow("terminated");
    await eventually(() => heard(id).includes("abandoned"), "news of abandoned");
  });

  it("still tells that a quote has expired", async () => {
    const { service, heard } = await losing(({ to }) => to === "failed", { script: { quote: (ctx) => ({ kind: "quoted", quote: { ...quoteFor(ctx), expiresAt: new Date(Date.now() + 300).toISOString() }, routeState: {} }) } });
    const { id } = await ask(service);
    await eventually(() => heard(id).includes("failed"), "news of failed");
  });

  it("still ends a hold", async () => {
    const quote = async (): Promise<QuoteResult> => {
      // Longer than it takes to look for holds that ran out, as with a real store.
      await sleep(1_200);
      return { kind: "failed", failure: { code: "ACCOUNT_NOT_READY", message: "Not connected." } };
    };
    const { service } = await losing(({ to }) => to === "on_hold", { account: new FakeAccount(), timing: { holdTtlMs: 200 }, script: { quote } });
    const { id } = await ask(service);
    expect((await reach(service, id, "failed")).failure?.code).toBe("ACCOUNT_NOT_READY");
  });

  it("still goes on with an approved purchase, once", async () => {
    const real = await memoryStore();
    let isDue = true;
    const store = interceptStore(real, {
      applyApproval: async (...given) => {
        const row = await real.applyApproval(...given);
        if (!isDue) return row;
        isDue = false;
        throw lost();
      },
    });
    const { service, route } = await harness({ store });
    const { id, quoteHash } = await askAndQuote(service);
    await expect(service.approve(owner, id, quoteHash)).rejects.toThrow("terminated");
    await reach(service, id, "confirmed");
    expect(route.executes).toEqual([id]);
  });

  it("still gets the price of a request", async () => {
    const real = await memoryStore();
    let isDue = true;
    const store = interceptStore(real, {
      insert: async (...given) => {
        const answer = await real.insert(...given);
        if (!isDue) return answer;
        isDue = false;
        throw lost();
      },
    });
    const { service } = await harness({ store });
    await expect(ask(service)).rejects.toThrow("terminated");
    const [purchase] = await service.listPurchases(owner);
    await reach(service, purchase?.id ?? "none", "awaiting_approval");
  });
});
