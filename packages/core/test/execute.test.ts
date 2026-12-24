import { inspect as inspectValue } from "node:util";
import { CheckoutHalt, type ExecuteResult, type Failure, type ObservedCheckout, type Purchase, type PurchaseState } from "@browsernet/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  agent,
  askAndApprove,
  askAndQuote,
  auditOf,
  buy,
  CARD_CVC,
  CARD_NUMBER,
  cleanUp,
  eventually,
  FakeWallet,
  gate,
  harness,
  interceptStore,
  lines,
  memoryStore,
  never,
  observedCheckout,
  orderFor,
  owner,
  reach,
  submitting,
  totals,
  type Execute,
  type Harness,
  type Script,
} from "./fakes.ts";

afterEach(cleanUp);

const none = (conclusive: boolean, failure?: Failure): Script["inspect"] => () => ({ kind: "none", conclusive, detail: "looked", ...(failure ? { failure } : {}) });
const confirmed = (): ExecuteResult => ({ kind: "confirmed", order: orderFor() });

/** Runs one purchase to the end and returns it with its audit trail. */
async function run(options: Parameters<typeof harness>[0]): Promise<Harness & { purchase: Purchase; types: string[] }> {
  const running = await harness(options);
  const purchase = await buy(running.service);
  const { types, intact } = await auditOf(running.service, purchase.id);
  expect(intact).toBe(true);
  expect(running.route.executes.length).toBeLessThanOrEqual(1);
  return { ...running, purchase, types };
}

describe("the policy check in both hooks", () => {
  const differences: [string, Partial<ObservedCheckout>, Failure["code"]][] = [
    ["a higher total", { totals: { ...totals, subtotal: 4900, total: 5736 } }, "TOTAL_MISMATCH"],
    ["a lower total", { totals: { ...totals, total: 5035 } }, "TOTAL_MISMATCH"],
    ["another currency", { currency: "CAD" }, "TOTAL_MISMATCH"],
    ["another SKU at the same price", { lines: lines.map((line) => ({ ...line, sku: "BN-SWAP" })) }, "ITEM_MISMATCH"],
    ["another quantity", { lines: lines.map((line) => ({ ...line, quantity: 2 })) }, "ITEM_MISMATCH"],
    ["an extra item", { lines: [...lines, { sku: "BN-GIFT", title: "Gift", quantity: 1, unitPrice: 0 }] }, "ITEM_MISMATCH"],
    ["no items", { lines: [] }, "ITEM_MISMATCH"],
    ["another merchant origin", { merchantOrigin: "http://localhost:4302" }, "MERCHANT_NOT_ALLOWED"],
    ["an unregistered payment origin", { paymentOrigin: "http://localhost:4302" }, "PAYMENT_ORIGIN_NOT_ALLOWED"],
    ["a payment origin that only starts like a registered one", { paymentOrigin: "http://localhost:4301.evil.example" }, "PAYMENT_ORIGIN_NOT_ALLOWED"],
    ["a checkout that makes no sense", { totals: { ...totals, total: Number.NaN } }, "PROTOCOL_ERROR"],
  ];

  it.each(differences)("halts before the card on %s", async (_name, change, expected) => {
    let sawCard = false;
    const execute: Execute = async (_ctx, hooks) => {
      await (await hooks.authorizePayment(observedCheckout(change))).use(async () => (sawCard = true));
      return confirmed();
    };
    const { purchase, wallet, types } = await run({ script: { execute } });
    expect(purchase).toMatchObject({ state: "failed", failure: { code: expected }, submittedAt: null, card: null });
    expect(sawCard).toBe(false);
    expect(wallet.credentials).toEqual([]);
    expect(types).toContain("policy.halted");
    await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
  });

  it.each(differences)("halts before the submit on %s", async (_name, change, expected) => {
    const execute: Execute = async (_ctx, hooks, { submit, routeState }) => {
      await hooks.authorizePayment(observedCheckout());
      await hooks.commitSubmit(observedCheckout(change), routeState);
      submit();
      return confirmed();
    };
    const { purchase, wallet, route } = await run({ script: { execute } });
    expect(purchase).toMatchObject({ state: "failed", failure: { code: expected }, submittedAt: null });
    expect(route.submits).toEqual([]);
    await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
  });

  it("accepts the merchant's own origin and ignores a changed title", async () => {
    const observed = observedCheckout({ paymentOrigin: "http://localhost:4300", lines: lines.map((line) => ({ ...line, title: "Pour-over" })) });
    const execute: Execute = async (_ctx, hooks, { submit, routeState }) => {
      await hooks.authorizePayment(observed);
      await hooks.commitSubmit(observed, routeState);
      submit();
      return confirmed();
    };
    expect((await run({ script: { execute } })).purchase.state).toBe("confirmed");
  });

  it("keeps the halt as the reason even when the adapter swallows it", async () => {
    const execute: Execute = async (_ctx, hooks) => {
      await hooks.authorizePayment(observedCheckout({ currency: "CAD" })).catch(() => undefined);
      return { kind: "failed", failure: { code: "MERCHANT_ERROR", message: "something else" } };
    };
    expect((await run({ script: { execute } })).purchase.failure?.code).toBe("TOTAL_MISMATCH");
  });
});

describe("the hooks as a one-way gate", () => {
  it("refuses a second authorizePayment and a second commitSubmit", async () => {
    const errors: unknown[] = [];
    const execute: Execute = async (_ctx, hooks, { submit, routeState }) => {
      const keep = (error: unknown) => void errors.push(error);
      await Promise.all([hooks.authorizePayment(observedCheckout()), hooks.authorizePayment(observedCheckout()).catch(keep)]);
      await Promise.all([hooks.commitSubmit(observedCheckout(), routeState), hooks.commitSubmit(observedCheckout(), routeState).catch(keep)]);
      submit();
      await hooks.commitSubmit(observedCheckout(), routeState).catch(keep);
      await hooks.authorizePayment(observedCheckout()).catch(keep);
      return confirmed();
    };
    const { purchase, wallet, types } = await run({ script: { execute } });
    expect(errors).toHaveLength(4);
    for (const error of errors) expect(error).toBeInstanceOf(CheckoutHalt);
    expect(purchase.state).toBe("confirmed");
    expect(wallet.credentials).toHaveLength(1);
    expect(types.filter((type) => type === "state.submitted")).toHaveLength(1);
  });

  it("refuses commitSubmit before authorizePayment, or while it is still running", async () => {
    for (const execute of [
      async (_ctx, hooks, { submit, routeState }) => (await hooks.commitSubmit(observedCheckout(), routeState), submit(), confirmed()),
      async (_ctx, hooks, { submit, routeState }) => {
        const authorizing = hooks.authorizePayment(observedCheckout());
        authorizing.catch(() => undefined);
        await hooks.commitSubmit(observedCheckout(), routeState);
        submit();
        return confirmed();
      },
    ] satisfies Execute[]) {
      const { purchase, route } = await run({ script: { execute } });
      expect(purchase).toMatchObject({ state: "failed", failure: { code: "INTERNAL" }, submittedAt: null });
      expect(route.submits).toEqual([]);
    }
  });

  it.each(["authorize", "commit"])("refuses to %s once the approval has expired", async (step) => {
    let now = Date.now();
    const execute: Execute = async (_ctx, hooks, { submit, routeState }) => {
      if (step === "authorize") now += 60_000;
      await hooks.authorizePayment(observedCheckout());
      now += 60_000;
      await hooks.commitSubmit(observedCheckout(), routeState);
      submit();
      return confirmed();
    };
    const { purchase, route, wallet } = await run({ script: { execute }, clock: () => new Date(now), timing: { approvalTtlMs: 60_000 } });
    expect(purchase).toMatchObject({ state: "failed", failure: { code: "APPROVAL_EXPIRED" } });
    expect(route.submits).toEqual([]);
    expect(wallet.credentials).toHaveLength(step === "authorize" ? 0 : 1);
  });

  it("throws from commitSubmit, and submits nothing, when `submitted` cannot be written", async () => {
    const store = await memoryStore();
    const failing = interceptStore(store, {
      apply: async (row, change, at) => {
        if (change.to === "submitted") throw new Error("disk full");
        return store.apply(row, change, at);
      },
    });
    const { purchase, route, wallet } = await run({ store: failing });
    expect(purchase).toMatchObject({ state: "failed", failure: { code: "INTERNAL" }, submittedAt: null });
    expect(route.submits).toEqual([]);
    await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
  });

  it("reconciles when the write went through but its confirmation was lost", async () => {
    const store = await memoryStore();
    const failing = interceptStore(store, {
      apply: async (row, change, at) => {
        const next = await store.apply(row, change, at);
        if (change.to === "submitted") throw new Error("connection reset");
        return next;
      },
    });
    const { purchase, route, wallet } = await run({ store: failing, script: { inspect: none(true) } });
    expect(route.submits).toEqual([]);
    expect(purchase).toMatchObject({ state: "failed", failure: { code: "NO_ORDER_FOUND" } });
    await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
  });

  it("does not let the adapter submit when time runs out while `submitted` is being written", async () => {
    const store = await memoryStore();
    const aborted = gate();
    const slow = interceptStore(store, {
      apply: async (row, change, at) => {
        if (change.to === "submitted") await aborted.opened;
        return store.apply(row, change, at);
      },
    });
    const execute: Execute = (ctx, hooks, tools) => {
      ctx.signal.addEventListener("abort", aborted.open);
      return submitting(confirmed)(ctx, hooks, tools);
    };
    const { purchase, route } = await run({ store: slow, script: { execute, inspect: none(true) }, timing: { executeTimeoutMs: 200 } });
    expect(route.submits).toEqual([]);
    expect(purchase).toMatchObject({ state: "failed", failure: { code: "NO_ORDER_FOUND" } });
    expect(purchase.submittedAt).not.toBeNull();
  });

  it("never executes when it is unclear whether `paying` was recorded", async () => {
    const store = await memoryStore();
    const failing = interceptStore(store, {
      apply: async (row, change, at) => {
        const next = await store.apply(row, change, at);
        if (change.to === "paying") throw new Error("connection reset");
        return next;
      },
    });
    const { purchase, route } = await run({ store: failing });
    expect(purchase).toMatchObject({ state: "failed", failure: { code: "CHECKOUT_INTERRUPTED" } });
    expect(route.executes).toEqual([]);
  });

  it("refuses to store card data as route state, and says so", async () => {
    const execute: Execute = async (_ctx, hooks, { submit }) => {
      const card = await hooks.authorizePayment(observedCheckout());
      const number = await card.use(async (details) => details.number.reveal());
      await hooks.commitSubmit(observedCheckout(), { form: { number } });
      submit();
      return confirmed();
    };
    const { purchase, route, types } = await run({ script: { execute } });
    expect(purchase).toMatchObject({ state: "failed", failure: { code: "INTERNAL" } });
    expect(route.submits).toEqual([]);
    expect(types).toContain("security.card_data_rejected");
  });
});

describe("before the submit", () => {
  it.each<[string, Execute, Failure["code"]]>([
    ["the adapter's failure", async () => ({ kind: "failed", failure: { code: "LOGIN_REQUIRED", message: "Sign in" } }), "LOGIN_REQUIRED"],
    ["a CheckoutHalt of its own", async () => Promise.reject(new CheckoutHalt({ code: "BOT_CHALLENGE", message: "Prove it" })), "BOT_CHALLENGE"],
    ["an exception", async () => Promise.reject(new TypeError("x is undefined")), "INTERNAL"],
    ["a synchronous throw", () => { throw new Error("sync"); }, "INTERNAL"],
    ["a result nobody knows", async () => ({ kind: "maybe" }) as unknown as ExecuteResult, "INTERNAL"],
  ])("fails with %s and cancels the spend", async (_name, execute, expected) => {
    const { purchase, wallet } = await run({ script: { execute } });
    expect(purchase).toMatchObject({ state: "failed", failure: { code: expected }, submittedAt: null });
    await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
  });

  it("times out, and shuts the gate on an adapter that carries on regardless", async () => {
    const release = gate();
    const refused = gate();
    const execute: Execute = async (ctx, hooks, tools) => {
      await hooks.authorizePayment(observedCheckout());
      await release.opened;
      return submitting(confirmed)(ctx, { ...hooks, authorizePayment: async () => ({ brand: "", last4: "", use: async (fn) => fn(undefined as never) }) }, tools).catch((error: unknown) => {
        refused.open();
        throw error;
      });
    };
    const { purchase, route, service, wallet } = await run({ script: { execute }, timing: { executeTimeoutMs: 30 } });
    expect(purchase).toMatchObject({ state: "failed", failure: { code: "CHECKOUT_TIMEOUT" } });
    await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
    release.open();
    await refused.opened;
    expect(route.submits).toEqual([]);
    expect((await service.getPurchase(owner, purchase.id)).state).toBe("failed");
  });

  it("takes the card back once the time is up", async () => {
    const release = gate();
    let outcome: unknown;
    const finished = gate();
    const execute: Execute = async (_ctx, hooks) => {
      const card = await hooks.authorizePayment(observedCheckout());
      await release.opened;
      outcome = await card.use(async () => "revealed").catch((error: unknown) => error);
      finished.open();
      return { kind: "uncertain", detail: "late" };
    };
    await run({ script: { execute }, timing: { executeTimeoutMs: 30 } });
    release.open();
    await finished.opened;
    expect(outcome).toBeInstanceOf(CheckoutHalt);
  });

  it.each([true, false])("hands off to the owner; the spend survives only if the card was revealed (%s)", async (revealed) => {
    const execute: Execute = async (_ctx, hooks) => {
      if (revealed) await hooks.authorizePayment(observedCheckout());
      return { kind: "handoff", handoff: { reason: "BUYER_INPUT_REQUIRED", message: "Pick a slot", continueUrl: "http://localhost:4300/checkout/s" } };
    };
    const { purchase, wallet, service } = await run({ script: { execute, inspect: none(false) } });
    expect(purchase).toMatchObject({ state: "handed_off", submittedAt: null, handoff: { reason: "BUYER_INPUT_REQUIRED", continueUrl: "http://localhost:4300/checkout/s" } });
    if (!revealed) await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
    await service.stop();
    expect(wallet.cancelled).toHaveLength(revealed ? 0 : 1);
  });

  it.each<ExecuteResult>([{ kind: "confirmed", order: orderFor({ id: "FORGED" }) }, { kind: "uncertain", detail: "I clicked it" }])(
    "does not believe an adapter that reports $kind without commitSubmit",
    async (result) => {
      const found = await run({ script: { execute: async () => result } });
      expect(found.purchase).toMatchObject({ state: "confirmed", order: { id: "ORDER-A" } });
      expect(found.types).toContain("adapter.contract_violation");
      expect(found.route.inspects.length).toBeGreaterThan(0);

      const empty = await run({ script: { execute: async () => result, inspect: none(true) } });
      expect(empty.purchase).toMatchObject({ state: "failed", failure: { code: "NO_ORDER_FOUND" }, order: null });
      await eventually(() => empty.wallet.cancelled.length === 1, "the spend is cancelled");
    },
  );
});

describe("after the submit", () => {
  it.each<Failure["code"]>(["PAYMENT_DECLINED", "TOTAL_MISMATCH", "OUT_OF_STOCK", "MERCHANT_ERROR", "NO_ORDER_FOUND"])(
    "accepts a returned %s as the merchant's answer and cancels the spend",
    async (code) => {
      const { purchase, wallet, route } = await run({ script: { execute: submitting(() => ({ kind: "failed", failure: { code, message: "no" } })) } });
      expect(purchase).toMatchObject({ state: "failed", failure: { code } });
      expect(purchase.submittedAt).not.toBeNull();
      expect(route.inspects).toEqual([]);
      await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
    },
  );

  it.each<[string, () => Promise<ExecuteResult> | ExecuteResult]>([
    ["an exception", () => Promise.reject(new Error("socket hang up"))],
    ["a CheckoutHalt", () => Promise.reject(new CheckoutHalt({ code: "PAYMENT_DECLINED", message: "no" }))],
    ["`uncertain`", () => ({ kind: "uncertain", detail: "no response" })],
    ["a failure that only says we could not see", () => ({ kind: "failed", failure: { code: "CHECKOUT_TIMEOUT", message: "slow" } })],
    ["an order that cannot be read", () => ({ kind: "confirmed", order: orderFor({ total: -5 }) })],
    ["an unknown result", () => ({ kind: "?" }) as unknown as ExecuteResult],
  ])("treats %s as uncertain, never as a failure", async (_name, finish) => {
    const { purchase, route, types, wallet } = await run({ script: { execute: submitting(finish), inspect: none(false) }, timing: { reconcileDeadlineMs: 60 } });
    expect(purchase).toMatchObject({ state: "handed_off", handoff: { reason: "OUTCOME_UNKNOWN" }, failure: null });
    expect(types).toContain("payment.outcome_uncertain");
    expect(route.submits).toHaveLength(1);
    expect(route.inspects[0]?.routeState).toEqual({ sessionId: "sess_1", attempt: "a" });
    expect(wallet.cancelled).toEqual([]);
  });

  it("treats a timeout as uncertain and does not trust a failure that arrives after the abort", async () => {
    const execute = submitting(
      (ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve({ kind: "failed", failure: { code: "PAYMENT_DECLINED", message: "guess" } }));
        }),
    );
    const { purchase } = await run({ script: { execute }, timing: { executeTimeoutMs: 40 } });
    expect(purchase.state).toBe("confirmed");
  });

  it("believes in no missing order while an execute call that ignored its abort is still running", async () => {
    const release = gate();
    const execute = submitting(async () => (await release.opened, confirmed()));
    const { service, purchase, route } = await run({ script: { execute, inspect: none(true) }, timing: { executeTimeoutMs: 40, reconcileDeadlineMs: 60 } });
    expect(purchase).toMatchObject({ state: "handed_off", handoff: { reason: "OUTCOME_UNKNOWN" } });
    release.open();
    expect(await reach(service, purchase.id, "failed")).toMatchObject({ failure: { code: "NO_ORDER_FOUND" }, handoff: null });
    expect(route.executes).toHaveLength(1);
  });

  it("hands off for 3-D Secure, and confirms when the owner completes it", async () => {
    const handoff = { reason: "THREE_DS_REQUIRED", message: "Authenticate", continueUrl: "http://localhost:4300/3ds" } as const;
    const { service, purchase, route, wallet } = await run({ script: { execute: submitting(() => ({ kind: "handoff", handoff })), inspect: () => ({ kind: "handoff", handoff }) } });
    expect(purchase).toMatchObject({ state: "handed_off", handoff });
    await eventually(() => route.inspects.length > 3, "it keeps looking");
    expect((await service.getPurchase(agent, purchase.id)).state).toBe("handed_off");
    route.script = {};
    expect(await reach(service, purchase.id, "confirmed")).toMatchObject({ order: { id: "ORDER-A" }, handoff: null });
    expect(wallet.cancelled).toEqual([]);
  });

  it("gives the spend back when the merchant later says that there is no order", async () => {
    const handoff = { reason: "THREE_DS_REQUIRED", message: "Authenticate", continueUrl: "http://localhost:4300/3ds" } as const;
    const { service, purchase, route, wallet } = await run({ script: { execute: submitting(() => ({ kind: "handoff", handoff })), inspect: () => ({ kind: "handoff", handoff }) } });
    expect(purchase.state).toBe("handed_off");
    route.script = { inspect: none(true) };
    await reach(service, purchase.id, "failed");
    await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
  });

  it("records an order with a different total and flags it", async () => {
    const { purchase, types } = await run({ script: { execute: submitting(() => ({ kind: "confirmed", order: orderFor({ total: 5386 }) })) } });
    expect(purchase).toMatchObject({ state: "confirmed", order: { total: 5386 }, approval: { total: 5036 } });
    expect(types.slice(-2)).toEqual(["state.confirmed", "policy.order_total_mismatch"]);
  });

  it("confirms an order whose number looks like a card, without putting it in the audit log", async () => {
    const id = "4111111111111111";
    const { purchase, service } = await run({ script: { execute: submitting(() => ({ kind: "confirmed", order: orderFor({ id, permalinkUrl: "javascript:alert(1)" }) })) } });
    expect(purchase).toMatchObject({ state: "confirmed", order: { id, permalinkUrl: "http://localhost:4300" } });
    expect(JSON.stringify(await service.audit(owner, purchase.id))).not.toContain(id);
  });

  it("masks an order number that is the card in use", async () => {
    const { purchase } = await run({ script: { execute: submitting(() => ({ kind: "confirmed", order: orderFor({ id: `X-${CARD_NUMBER}` }) })) } });
    expect(purchase).toMatchObject({ state: "confirmed", order: { id: "X-[removed]" } });
  });
});

describe("reconciling", () => {
  const uncertain = submitting(() => ({ kind: "uncertain", detail: "lost" }));

  it("backs off through errors, silence and hanging inspections until the order shows", async () => {
    let looks = 0;
    const inspect: Script["inspect"] = () => {
      looks += 1;
      if (looks === 1) throw new Error("ECONNREFUSED");
      if (looks < 5) return { kind: "none", conclusive: false, detail: "processing" };
      return { kind: "order", order: orderFor() };
    };
    const { purchase, types } = await run({ script: { execute: uncertain, inspect } });
    expect(purchase.state).toBe("confirmed");
    expect(looks).toBe(5);
    expect(types.filter((type) => type === "reconcile.unsettled")).toHaveLength(2);
  });

  it("ends in failed with the merchant's reason only on a conclusive none", async () => {
    const { purchase, wallet } = await run({ script: { execute: uncertain, inspect: none(true, { code: "PAYMENT_DECLINED", message: "declined" }) } });
    expect(purchase).toMatchObject({ state: "failed", failure: { code: "PAYMENT_DECLINED" } });
    await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
  });

  it("hands off at the deadline even when every inspection hangs", async () => {
    const { purchase } = await run({ script: { execute: uncertain, inspect: () => never() }, timing: { reconcileDeadlineMs: 60, reconcileMaxMs: 10 } });
    expect(purchase).toMatchObject({ state: "handed_off", handoff: { reason: "OUTCOME_UNKNOWN" } });
  });

  it("settles a handed-off purchase later, when the merchant finally answers", async () => {
    for (const [inspect, state] of [
      [none(true), "failed"],
      [() => ({ kind: "order", order: orderFor() }), "confirmed"],
      [() => ({ kind: "order", order: orderFor({ status: "cancelled", refunded: 5036 }) }), "cancelled"],
    ] satisfies [Script["inspect"], PurchaseState][]) {
      const { service, purchase, route } = await run({ script: { execute: uncertain, inspect: none(false) }, timing: { reconcileDeadlineMs: 15 } });
      expect(purchase.state).toBe("handed_off");
      route.script = { inspect };
      expect((await reach(service, purchase.id, state)).handoff).toBeNull();
    }
  });
});

describe("watching orders", () => {
  it("records a refund, then a late cancellation, then the rest of the refund", async () => {
    const { service, purchase, route } = await run({});
    const refunded = async (amount: number) => (await service.getPurchase(owner, purchase.id)).order?.refunded === amount;
    route.script = { inspect: () => ({ kind: "order", order: orderFor({ refunded: 1000 }) }) };
    await eventually(() => refunded(1000), "the partial refund shows");
    expect((await service.getPurchase(owner, purchase.id)).state).toBe("confirmed");
    route.script = { inspect: () => ({ kind: "order", order: orderFor({ status: "cancelled", refunded: 1000 }) }) };
    expect(await reach(service, purchase.id, "cancelled")).toMatchObject({ order: { status: "cancelled", refunded: 1000 } });
    route.script = { inspect: () => ({ kind: "order", order: orderFor({ status: "cancelled", refunded: 5036 }) }) };
    await eventually(() => refunded(5036), "the full refund shows");
    const { types, intact } = await auditOf(service, purchase.id);
    expect(intact).toBe(true);
    expect(types.slice(-4)).toEqual(["state.confirmed", "order.refunded", "state.cancelled", "order.refunded"]);
    expect((await service.receipt(owner, purchase.id)).order.status).toBe("cancelled");
  });

  it("ignores a missing or different order, and stops after orderWatchForMs", async () => {
    let now = Date.now();
    const { service, purchase, route } = await run({ clock: () => new Date(now) });
    route.script = { inspect: none(true) };
    await eventually(() => route.inspects.length > 2, "it looks");
    route.script = { inspect: () => ({ kind: "order", order: orderFor({ id: "ORDER-B", status: "cancelled" }) }) };
    await eventually(async () => (await auditOf(service, purchase.id)).types.includes("policy.unexpected_order"), "the other order is noted");
    expect((await service.getPurchase(owner, purchase.id)).state).toBe("confirmed");
    now += 60_000;
    let looks = -1;
    await eventually(async () => {
      const before = looks;
      looks = route.inspects.length;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return before === looks;
    }, "it stops looking");
  });
});

describe("the wallet", () => {
  it.each([
    ["denied", "WALLET_DENIED"],
    ["expired", "WALLET_UNAVAILABLE"],
    ["failed", "WALLET_UNAVAILABLE"],
    ["cancelled", "WALLET_UNAVAILABLE"],
  ] as const)("fails when the spend ends up %s, without executing", async (status, expected) => {
    const wallet = new FakeWallet();
    wallet.initial = "pending";
    const { service, route } = await harness({ wallet });
    const { id } = await askAndApprove(service);
    await eventually(() => wallet.spends.size === 1, "the spend exists");
    wallet.setAll(status);
    expect(await reach(service, id, "failed")).toMatchObject({ failure: { code: expected }, walletApprovalUrl: null });
    expect(route.executes).toEqual([]);
  });

  it("waits for the owner to approve the spend, riding out polling errors", async () => {
    const wallet = new FakeWallet();
    wallet.initial = "pending";
    let polls = 0;
    wallet.before.getSpend = () => {
      polls += 1;
      if (polls < 3) throw new Error("offline");
    };
    const { service, route } = await harness({ wallet });
    const { id } = await askAndApprove(service);
    await eventually(() => polls > 5, "it polls");
    expect((await service.getPurchase(owner, id)).state).toBe("approved");
    wallet.setAll("approved");
    await reach(service, id, "confirmed");
    expect(route.executes).toHaveLength(1);
  });

  it("asks again with the same key when a request fails, then gives up", async () => {
    const wallet = new FakeWallet();
    let failures = 2;
    wallet.before.requestSpend = () => {
      failures -= 1;
      if (failures >= 0) throw new Error("offline");
    };
    const { purchase } = await run({ wallet });
    expect(purchase.state).toBe("confirmed");
    expect(new Set(wallet.requests.map((asked) => asked.idempotencyKey)).size).toBe(1);

    failures = 1_000;
    const { purchase: second } = await run({ wallet });
    expect(second).toMatchObject({ state: "failed", failure: { code: "WALLET_UNAVAILABLE" } });
  });

  it.each([
    ["walletTimeoutMs", { walletTimeoutMs: 30 }, "WALLET_UNAVAILABLE"],
    ["the approval's own expiry", { approvalTtlMs: 30 }, "APPROVAL_EXPIRED"],
  ])("does not wait beyond %s", async (_name, timing, expected) => {
    const wallet = new FakeWallet();
    wallet.initial = "pending";
    const { purchase } = await run({ wallet, timing });
    expect(purchase).toMatchObject({ state: "failed", failure: { code: expected } });
    await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
  });

  it("refuses a spend for another amount", async () => {
    const wallet = new FakeWallet();
    const request = wallet.requestSpend.bind(wallet);
    wallet.requestSpend = async (spend) => ({ ...(await request(spend)), amount: spend.totals.total + 1 });
    const { purchase, route, types } = await run({ wallet });
    expect(purchase).toMatchObject({ state: "failed", failure: { code: "WALLET_UNAVAILABLE" } });
    expect(route.executes).toEqual([]);
    expect(types).toContain("policy.spend_mismatch");
  });

  it("fails before the submit when the card is not released", async () => {
    const wallet = new FakeWallet();
    wallet.before.credential = () => Promise.reject(new Error("no card"));
    const { purchase, route } = await run({ wallet });
    expect(purchase).toMatchObject({ state: "failed", failure: { code: "WALLET_UNAVAILABLE" } });
    expect(route.submits).toEqual([]);
  });

  it("retries a cancel that fails, and gives up loudly", async () => {
    const wallet = new FakeWallet();
    let failures = 1;
    wallet.before.cancel = () => {
      failures -= 1;
      if (failures >= 0) throw new Error("offline");
    };
    const execute: Execute = async () => ({ kind: "failed", failure: { code: "OUT_OF_STOCK", message: "gone" } });
    await run({ wallet, script: { execute } });
    await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
    failures = 1_000;
    const { service, purchase } = await run({ wallet, script: { execute } });
    await eventually(async () => (await auditOf(service, purchase.id)).types.includes("wallet.cancel_failed"), "the failure is recorded");
  });
});

describe("races with cancel", () => {
  it("either cancels before `paying` with nothing executed, or loses", async () => {
    const wallet = new FakeWallet();
    const { service, route } = await harness({ wallet });
    let cancelled = 0;
    for (let round = 0; round < 25; round++) {
      const answer = gate();
      wallet.before.requestSpend = () => answer.opened;
      const { id, quoteHash } = await askAndQuote(service);
      await service.approve(owner, id, quoteHash);
      // The wallet answers after the cancel, or up to five turns of the event loop before it.
      if (round % 6 > 0) answer.open();
      for (let i = 0; i < round % 6; i++) await new Promise((resolve) => setImmediate(resolve));
      const cancelling = service.cancel(agent, id).then(
        () => true,
        () => false,
      );
      const won = await cancelling;
      answer.open();
      if (won) cancelled += 1;
      const settled = await reach(service, id, "confirmed", "abandoned");
      expect(settled.state).toBe(won ? "abandoned" : "confirmed");
      expect(route.executes.filter((executed) => executed === id)).toHaveLength(won ? 0 : 1);
    }
    expect(cancelled).toBeGreaterThan(0);
  });

  it("executes once when two services share the store", async () => {
    const store = await memoryStore();
    const first = await harness({ store });
    const second = await harness({ store, route: first.route, wallet: first.wallet });
    const purchases = await Promise.all(Array.from({ length: 10 }, () => askAndQuote(first.service)));
    await Promise.all(
      purchases.map(async ({ id, quoteHash }) => {
        const results = await Promise.allSettled([first.service.approve(owner, id, quoteHash), second.service.approve(owner, id, quoteHash)]);
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        await reach(second.service, id, "confirmed");
      }),
    );
    expect([...first.route.executes].sort()).toEqual(purchases.map(({ id }) => id).sort());
  });
});

describe("the card", () => {
  it("never reaches the database, the API or the log, whatever a careless adapter does with it", async () => {
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.map((arg) => (typeof arg === "string" ? arg : inspectValue(arg))).join(" "));
    try {
      const leak: Execute = async (ctx, hooks, { submit, routeState }) => {
        const card = await hooks.authorizePayment(observedCheckout());
        const [number, cvc] = await card.use(async (details) => [details.number.reveal(), details.cvc.reveal()] as const);
        ctx.note("typed", { number });
        await hooks.commitSubmit(observedCheckout(), routeState);
        submit();
        throw new Error(`fill("${number}") then fill("${cvc}") failed`);
      };
      const inspect: Script["inspect"] = () => ({ kind: "none", conclusive: false, detail: `card ${CARD_NUMBER.replace(/(\d{4})(?=\d)/g, "$1 ")} is processing` });
      const { service, store, purchase } = await run({ script: { execute: leak, inspect }, timing: { reconcileDeadlineMs: 30 } });
      const everything = JSON.stringify([await store.events(purchase.id), await service.getPurchase(owner, purchase.id), await service.audit(owner, purchase.id), logged]);
      expect(everything.replace(/[\s-]/g, "")).not.toContain(CARD_NUMBER);
      expect(everything).not.toContain(`"${CARD_CVC}"`);
      expect(everything).not.toContain(`(\\"${CARD_CVC}`);
      expect(everything).toContain("security.card_data_rejected");
    } finally {
      console.error = original;
    }
  });
});
