import { type Actor, ServiceError, type Failure, type PurchaseState, type QuoteResult } from "@browsernet/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  agent,
  ask,
  askAndApprove,
  askAndQuote,
  auditOf,
  buy,
  CARD_NUMBER,
  cleanUp,
  eventually,
  FakeRoute,
  FakeWallet,
  gate,
  harness,
  memoryStore,
  merchant,
  never,
  orderFor,
  otherAgent,
  owner,
  quoteFor,
  reach,
  request,
  submitting,
  totals,
  type Script,
} from "./fakes.ts";

afterEach(cleanUp);

const code = (expected: string) => expect.objectContaining({ name: "ServiceError", code: expected });

describe("the whole purchase", () => {
  it("quotes, waits for the owner, pays once and confirms", async () => {
    const { service, route, wallet } = await harness();
    const asked = await ask(service);
    expect(asked).toMatchObject({ state: "draft", agentId: "agent-1", ownerId: "owner-1", merchantName: "Sandbox Shop", quote: null });

    const quoted = await reach(service, asked.id, "awaiting_approval");
    expect(quoted.quote?.totals.total).toBe(5036);
    expect(wallet.requests).toHaveLength(0);

    const approved = await service.approve(owner, asked.id, quoted.quoteHash ?? "");
    expect(approved).toMatchObject({ state: "approved", approval: { total: 5036, currency: "USD", approvedBy: "owner-1", quoteHash: quoted.quoteHash } });

    const done = await reach(service, asked.id, "confirmed");
    expect(done).toMatchObject({ order: { id: "ORDER-A", total: 5036 }, card: { brand: "visa", last4: "1984" }, failure: null, handoff: null });
    expect(done.submittedAt).not.toBeNull();
    expect(route.executes).toEqual([asked.id]);
    expect(route.submits).toEqual([asked.id]);
    expect(wallet.requests[0]).toMatchObject({ idempotencyKey: approved.approval?.id, totals, currency: "USD" });
    expect(wallet.requests[0]?.context.length).toBeGreaterThanOrEqual(100);
    expect(wallet.cancelled).toEqual([]);

    const { types, intact } = await auditOf(service, asked.id);
    expect(intact).toBe(true);
    expect(types).toEqual([
      "state.draft",
      "state.quoted",
      "state.awaiting_approval",
      "state.approved",
      "wallet.spend_requested",
      "state.paying",
      "payment.authorized",
      "state.submitted",
      "state.confirmed",
    ]);
  });

  it("issues a receipt only when there is an order", async () => {
    const { service } = await harness();
    const quoted = await askAndQuote(service);
    await expect(service.receipt(owner, quoted.id)).rejects.toEqual(code("WRONG_STATE"));
    await service.approve(owner, quoted.id, quoted.quoteHash);
    await reach(service, quoted.id, "confirmed");
    const receipt = await service.receipt(agent, quoted.id);
    const { events } = await auditOf(service, quoted.id);
    expect(receipt).toMatchObject({ purchaseId: quoted.id, order: { id: "ORDER-A" }, totals, approvedBy: "owner-1", auditHead: events.at(-1)?.hash });
    await expect(service.receipt(otherAgent, quoted.id)).rejects.toEqual(code("NOT_FOUND"));
  });
});

describe("requestPurchase", () => {
  it("returns the same purchase for the same key and body, and refuses another body", async () => {
    const { service, route } = await harness();
    const [first, second] = await Promise.all([service.requestPurchase(agent, request, "k"), service.requestPurchase(agent, request, "k")]);
    expect(second.id).toBe(first.id);
    await reach(service, first.id, "awaiting_approval");
    expect((await service.requestPurchase(agent, request, "k")).state).toBe("awaiting_approval");
    expect(route.quotes).toHaveLength(1);
    await expect(service.requestPurchase(agent, { ...request, quantity: 2 }, "k")).rejects.toEqual(code("IDEMPOTENCY_CONFLICT"));
    expect((await service.requestPurchase(otherAgent, request, "k")).id).not.toBe(first.id);
  });

  it.each([
    ["an unknown merchant", { ...request, merchantId: "elsewhere" }, "k"],
    ["a zero quantity", { ...request, quantity: 0 }, "k"],
    ["an extra field", { ...request, price: 1 }, "k"],
    ["a card number in the reason", { ...request, reason: `use ${CARD_NUMBER}` }, "k"],
    ["an amount that passes for a card number", { ...request, maxTotal: 4111111111111111 }, "k"],
    ["a reason without readable text", { ...request, reason: "\u202e\u200b" }, "k"],
    ["an empty key", request, " "],
  ])("refuses %s", async (_name, body, key) => {
    const { service } = await harness();
    await expect(service.requestPurchase(agent, body, key)).rejects.toEqual(code("INVALID_REQUEST"));
    expect(await service.listPurchases(owner)).toEqual([]);
  });

  it("does not let the owner's credential act as an agent", async () => {
    const { service } = await harness();
    await expect(service.requestPurchase(owner, request, "k")).rejects.toEqual(code("FORBIDDEN"));
  });

  it("accepts requests before start and works on them afterwards", async () => {
    const { service } = await harness();
    await service.stop();
    const { id } = await ask(service);
    expect((await service.getPurchase(agent, id)).state).toBe("draft");
    await service.start();
    await reach(service, id, "awaiting_approval");
  });
});

describe("who may see and do what", () => {
  it("hides other agents' purchases and keeps owner actions from agents", async () => {
    const { service } = await harness();
    const { id, quoteHash } = await askAndQuote(service);
    for (const attempt of [
      () => service.getPurchase(otherAgent, id),
      () => service.cancel(otherAgent, id),
      () => service.receipt(otherAgent, id),
      () => service.waitForChange(otherAgent, id, ["awaiting_approval"], 5_000),
      () => service.getPurchase(agent, "pur_nope"),
      () => service.approve(owner, "pur_nope", quoteHash),
      () => service.decline(owner, "pur_nope"),
      () => service.audit(owner, "pur_nope"),
    ]) {
      await expect(attempt()).rejects.toEqual(code("NOT_FOUND"));
    }
    for (const actor of [agent, otherAgent]) {
      await expect(service.approve(actor, id, quoteHash)).rejects.toEqual(code("FORBIDDEN"));
      await expect(service.decline(actor, id)).rejects.toEqual(code("FORBIDDEN"));
      await expect(service.audit(actor, id)).rejects.toEqual(code("FORBIDDEN"));
      await expect(service.metrics(actor)).rejects.toEqual(code("FORBIDDEN"));
    }
    expect(await service.listPurchases(otherAgent)).toEqual([]);
    expect((await service.listPurchases(agent)).map((purchase) => purchase.id)).toEqual([id]);
    expect((await service.getPurchase(agent, id)).state).toBe("awaiting_approval");
  });

  it("takes the owner of other purchases for nobody", async () => {
    const { service } = await harness();
    const { id, quoteHash } = await askAndQuote(service);
    const stranger: Actor = { kind: "owner", id: "owner-2" };
    for (const attempt of [() => service.getPurchase(stranger, id), () => service.cancel(stranger, id), () => service.receipt(stranger, id), () => service.waitForChange(stranger, id, ["awaiting_approval"], 5_000)]) {
      await expect(attempt()).rejects.toEqual(code("NOT_FOUND"));
    }
    for (const attempt of [() => service.approve(stranger, id, quoteHash), () => service.decline(stranger, id), () => service.retry(stranger, id), () => service.audit(stranger, id), () => service.metrics(stranger)]) {
      await expect(attempt()).rejects.toEqual(code("FORBIDDEN"));
    }
    expect(() => service.onChange(stranger, () => undefined)).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
    expect(await service.listPurchases(stranger)).toEqual([]);
    expect((await service.getPurchase(owner, id)).state).toBe("awaiting_approval");
  });

  it("validates list filters", async () => {
    const { service } = await harness();
    await askAndQuote(service);
    expect(await service.listPurchases(owner, { states: ["confirmed"] })).toEqual([]);
    expect(await service.listPurchases(owner, { states: ["awaiting_approval"], limit: 1_000_000 })).toHaveLength(1);
    await expect(service.listPurchases(owner, { limit: 0 })).rejects.toEqual(code("INVALID_REQUEST"));
    await expect(service.listPurchases(owner, { states: ["nope" as PurchaseState] })).rejects.toEqual(code("INVALID_REQUEST"));
  });

  it("never shows route state or the spend ID", async () => {
    const { service } = await harness();
    const done = await buy(service);
    expect(JSON.stringify([done, await service.receipt(owner, done.id)])).not.toMatch(/sess_1|spend_/);
  });
});

describe("quoting", () => {
  const failing = (failure: Failure["code"]): QuoteResult => ({ kind: "failed", failure: { code: failure, message: "x" } });
  const quoted = (change: (quote: ReturnType<typeof quoteFor>) => void): Script => ({
    quote: (ctx) => {
      const quote = quoteFor(ctx);
      change(quote);
      return { kind: "quoted", quote, routeState: { sessionId: "s" } };
    },
  });

  it.each<[string, Script, Failure["code"]]>([
    ["the adapter's own failure", { quote: () => failing("OUT_OF_STOCK") }, "OUT_OF_STOCK"],
    ["an exception", { quote: () => Promise.reject(new Error("boom")) }, "INTERNAL"],
    ["another SKU", quoted((q) => q.lines.forEach((line) => (line.sku = "BN-OTHER"))), "ITEM_MISMATCH"],
    ["another quantity", quoted((q) => q.lines.forEach((line) => (line.quantity = 2))), "ITEM_MISMATCH"],
    ["an extra line", quoted((q) => q.lines.push({ sku: "BN-GIFT", title: "Gift", quantity: 1, unitPrice: 0 })), "ITEM_MISMATCH"],
    ["totals that do not add up", quoted((q) => (q.totals.tax += 1)), "TOTAL_MISMATCH"],
    ["another currency", quoted((q) => (q.currency = "EUR")), "TOTAL_MISMATCH"],
    ["more than maxTotal", quoted((q) => ((q.totals.total = 10_001), (q.totals.subtotal = 10_001 - 836))), "OVER_CAP"],
    ["another merchant", quoted((q) => (q.merchantOrigin = "http://localhost:4302")), "MERCHANT_NOT_ALLOWED"],
    ["an expired quote", quoted((q) => (q.expiresAt = q.quotedAt)), "QUOTE_EXPIRED"],
    ["an absurd total", quoted((q) => (q.totals.total = q.totals.subtotal = 4111111111111111)), "PROTOCOL_ERROR"],
    ["a negative total", quoted((q) => (q.totals.total = -1)), "PROTOCOL_ERROR"],
    // Whoever approves is shown why the store was trusted, so that must not get lost quietly.
    ["an unreadable word about the store", { quote: (ctx) => ({ kind: "quoted", quote: quoteFor(ctx), routeState: {}, store: { site: "kiln.example", since: "long ago", ratings: { count: 400, value: 4.8 } } }) }, "PROTOCOL_ERROR"],
    ["card data in the route state", { quote: (ctx) => ({ kind: "quoted", quote: quoteFor(ctx), routeState: { pan: "4111-1111-1111-1111" } }) }, "INTERNAL"],
    ["no usable route", { quote: () => ({ kind: "unsupported", detail: "no" }) }, "MERCHANT_ERROR"],
  ])("fails on %s", async (_name, script, expected) => {
    const { service, wallet } = await harness({ script });
    const { id } = await ask(service);
    expect((await reach(service, id, "failed")).failure?.code).toBe(expected);
    expect(wallet.requests).toHaveLength(0);
    expect((await auditOf(service, id)).intact).toBe(true);
  });

  it("tries the next route only after `unsupported`", async () => {
    const store = await memoryStore();
    const ucp = new FakeRoute({ quote: () => ({ kind: "unsupported", detail: "404" }) });
    const browser = new FakeRoute({}, "browser");
    const { service } = await harness({ store, routes: { ucp, browser } });
    const done = await buy(service);
    expect(done).toMatchObject({ state: "confirmed", quote: { route: "browser" } });
    expect(ucp.executes).toEqual([]);

    ucp.script = { quote: () => failing("AGENT_REFUSED") };
    const { id } = await ask(service);
    expect((await reach(service, id, "failed")).failure?.code).toBe("AGENT_REFUSED");
    expect(browser.quotes).toHaveLength(1);
  });

  it("gives up on a quote that never comes, even from an adapter that ignores its signal", async () => {
    const { service } = await harness({ script: { quote: () => never() }, timing: { quoteTimeoutMs: 20 } });
    const { id } = await ask(service);
    expect((await reach(service, id, "failed")).failure?.code).toBe("CHECKOUT_TIMEOUT");
  });

  it("does not contact a merchant that the owner has not allowed", async () => {
    const { service, route } = await harness({ policy: { allowedMerchants: [] } });
    const { id } = await ask(service);
    expect((await reach(service, id, "failed")).failure?.code).toBe("MERCHANT_NOT_ALLOWED");
    expect(route.quotes).toEqual([]);
  });

  it.each([
    ["one purchase", { perPurchaseCap: totals.total - 1 }],
    ["the day", { dailyCap: totals.total - 1 }],
  ])("enforces the cap for %s at quote time, and allows the exact cap", async (_name, policy) => {
    const { service } = await harness({ policy });
    const { id } = await ask(service);
    expect((await reach(service, id, "failed")).failure?.code).toBe("OVER_CAP");
    const exact = await harness({ policy: Object.fromEntries(Object.entries(policy).map(([name, cap]) => [name, cap + 1])) });
    await askAndQuote(exact.service);
  });

  it("limits the quote to its TTL and cleans the merchant's text", async () => {
    const at = new Date("2026-12-21T12:00:00.000Z");
    const script: Script = quoted((q) => q.lines.forEach((line) => (line.title = `\u202eEvil\u0000\n ${"x".repeat(180)}`)));
    const { service } = await harness({ script, clock: () => at, timing: { quoteTtlMs: 60_000 } });
    const { quote } = await askAndQuote(service);
    expect(quote).toMatchObject({ quotedAt: at.toISOString(), expiresAt: "2026-12-21T12:01:00.000Z" });
    expect(quote?.lines[0]?.title).toMatch(/^Evil x+$/);
  });

  it("cleans failure text and drops links that are not http(s)", async () => {
    const message = `Declined \u202e<b>${"y".repeat(600)}`;
    const { service } = await harness({ script: { quote: () => ({ kind: "failed", failure: { code: "MERCHANT_ERROR", message, continueUrl: "javascript:alert(1)" } }) } });
    const { id } = await ask(service);
    const { failure } = await reach(service, id, "failed");
    expect(failure?.message).toMatch(/^Declined <b>y+…$/);
    expect(failure?.message).toHaveLength(500);
    expect(failure).not.toHaveProperty("continueUrl");
  });

  it("stores notes from the adapter under its own name, without card data", async () => {
    const { service } = await harness({
      script: {
        quote: (ctx) => {
          ctx.note("state.confirmed", { step: "shipping\u0007", secret: undefined });
          ctx.note("typed", { value: CARD_NUMBER });
          ctx.note("big", { value: Array.from({ length: 50 }, () => "z".repeat(400)) });
          return { kind: "quoted", quote: quoteFor(ctx), routeState: {} };
        },
      },
    });
    const { id } = await askAndQuote(service);
    const { events, intact } = await auditOf(service, id);
    expect(intact).toBe(true);
    expect(events.slice(1, 4).map(({ type, data }) => ({ type, data }))).toEqual([
      { type: "route.state.confirmed", data: { step: "shipping" } },
      { type: "security.card_data_rejected", data: { source: "route.typed" } },
      { type: "route.big", data: { dropped: "too large" } },
    ]);
  });
});

describe("approving", () => {
  it("needs the current quote hash and the right state", async () => {
    const { service, route } = await harness();
    const { id, quoteHash } = await askAndQuote(service);
    await expect(service.approve(owner, id, "0".repeat(64))).rejects.toEqual(code("QUOTE_CHANGED"));
    expect((await service.getPurchase(owner, id)).state).toBe("awaiting_approval");
    await service.approve(owner, id, quoteHash);
    await expect(service.approve(owner, id, quoteHash)).rejects.toEqual(code("WRONG_STATE"));
    await reach(service, id, "confirmed");
    expect(route.executes).toHaveLength(1);
  });

  it("does not let parallel approvals slip under the daily cap together", async () => {
    const { service } = await harness({ policy: { dailyCap: totals.total * 2 + 1 } });
    const quotes = await Promise.all([1, 2, 3, 4, 5].map(() => askAndQuote(service)));
    const results = await Promise.allSettled(quotes.map(({ id, quoteHash }) => service.approve(owner, id, quoteHash)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    for (const result of results) if (result.status === "rejected") expect(result.reason).toEqual(code("WRONG_STATE"));
    const settled = await Promise.all(quotes.map(({ id }) => reach(service, id, "confirmed", "failed")));
    expect(settled.filter((purchase) => purchase.state === "confirmed")).toHaveLength(2);
    expect(settled.filter((purchase) => purchase.failure?.code === "OVER_CAP")).toHaveLength(3);
  });

  it("counts a day back from now, and stops counting purchases that failed", async () => {
    let now = Date.parse("2026-12-21T12:00:00.000Z");
    const decline = submitting(() => ({ kind: "failed", failure: { code: "PAYMENT_DECLINED", message: "no" } }));
    const { service, route } = await harness({ policy: { dailyCap: totals.total }, clock: () => new Date(now), script: { execute: decline } });
    expect((await buy(service)).state).toBe("failed");
    route.script = {};
    expect((await buy(service)).state).toBe("confirmed");
    const { id } = await ask(service);
    expect((await reach(service, id, "failed")).failure?.code).toBe("OVER_CAP");
    now += 24 * 60 * 60_000;
    expect((await buy(service)).state).toBe("confirmed");
  });

  it("expires quotes on its own and refuses to approve an expired one", async () => {
    let now = Date.parse("2026-12-21T12:00:00.000Z");
    const { service, route } = await harness({ clock: () => new Date(now), timing: { quoteTtlMs: 1_000 } });
    const first = await askAndQuote(service);
    const second = await askAndQuote(service);
    now += 1_000;
    await expect(service.approve(owner, first.id, first.quoteHash)).rejects.toBeInstanceOf(ServiceError);
    for (const { id } of [first, second]) expect((await reach(service, id, "failed")).failure?.code).toBe("QUOTE_EXPIRED");
    expect(route.executes).toEqual([]);
  });

  it("lets exactly one of several approvals and declines win", async () => {
    const { service, route, wallet } = await harness();
    for (let round = 0; round < 15; round++) {
      const { id, quoteHash } = await askAndQuote(service);
      const actions = [() => service.approve(owner, id, quoteHash), () => service.decline(owner, id), () => service.approve(owner, id, quoteHash), () => service.decline(owner, id)];
      const order = actions.map((_, i) => actions[(i + round) % actions.length]);
      const results = await Promise.allSettled(order.map((action) => action?.()));
      const winners = results.filter((result) => result.status === "fulfilled");
      expect(winners).toHaveLength(1);
      for (const result of results) if (result.status === "rejected") expect(result.reason).toEqual(code("WRONG_STATE"));
      const settled = await reach(service, id, "confirmed", "abandoned");
      expect(winners[0]).toMatchObject({ value: { state: settled.state === "confirmed" ? "approved" : "abandoned" } });
      expect(route.executes.filter((executed) => executed === id)).toHaveLength(settled.state === "confirmed" ? 1 : 0);
      expect((await auditOf(service, id)).intact).toBe(true);
    }
    expect(wallet.cancelled).toEqual([]);
  });
});

describe("cancelling", () => {
  it("works while quoting, interrupts the quote, and is final", async () => {
    let aborted = false;
    const started = gate();
    const { service } = await harness({
      script: {
        quote: (ctx) =>
          new Promise((_, reject) => {
            started.open();
            ctx.signal.addEventListener("abort", () => ((aborted = true), reject(new Error("aborted"))));
          }),
      },
    });
    const { id } = await ask(service);
    await started.opened;
    expect(await service.cancel(agent, id)).toMatchObject({ state: "abandoned", failure: null });
    await eventually(() => aborted, "the quote is aborted");
    await expect(service.cancel(owner, id)).rejects.toEqual(code("WRONG_STATE"));
    expect((await auditOf(service, id)).events.at(-1)).toMatchObject({ actor: "agent", type: "state.abandoned", data: { action: "cancelled" } });
  });

  it("cancels the spend when the purchase is called off while the wallet waits", async () => {
    const wallet = new FakeWallet();
    wallet.initial = "pending";
    const { service, route } = await harness({ wallet });
    const { id } = await askAndApprove(service);
    await eventually(async () => (await service.getPurchase(agent, id)).walletApprovalUrl !== null, "the wallet URL shows");
    expect((await service.getPurchase(agent, id)).walletApprovalUrl).toBe("https://wallet.example.com/approve/abc");
    expect(await service.cancel(agent, id)).toMatchObject({ state: "abandoned", walletApprovalUrl: null });
    await eventually(() => wallet.cancelled.length === 1, "the spend is cancelled");
    expect(route.executes).toEqual([]);
  });

  it("cancels a spend that the wallet returns only after the purchase was called off", async () => {
    const wallet = new FakeWallet();
    const asked = gate();
    const answer = gate();
    wallet.before.requestSpend = () => (asked.open(), answer.opened);
    const { service, route } = await harness({ wallet });
    const { id } = await askAndApprove(service);
    await asked.opened;
    await service.cancel(owner, id);
    answer.open();
    await eventually(() => wallet.cancelled.length === 1, "the late spend is cancelled");
    expect(route.executes).toEqual([]);
    expect((await service.getPurchase(owner, id)).state).toBe("abandoned");
  });

  it("is refused once payment has started", async () => {
    const entered = gate();
    const finish = gate();
    const { service } = await harness({
      script: { execute: async (ctx, hooks, tools) => (entered.open(), await finish.opened, submitting(() => ({ kind: "confirmed", order: orderFor() }))(ctx, hooks, tools)) },
    });
    const { id } = await askAndApprove(service);
    await entered.opened;
    await expect(service.cancel(owner, id)).rejects.toEqual(code("WRONG_STATE"));
    await expect(service.decline(owner, id)).rejects.toEqual(code("WRONG_STATE"));
    finish.open();
    await reach(service, id, "confirmed");
  });
});

describe("waitForChange", () => {
  it("wakes on the change itself, returns at the timeout, and answers at once when there is nothing to wait for", async () => {
    const { service } = await harness();
    const { id, quoteHash } = await askAndQuote(service);
    expect((await service.waitForChange(agent, id, ["draft"], 10_000)).state).toBe("awaiting_approval");
    const before = performance.now();
    expect((await service.waitForChange(agent, id, ["awaiting_approval"], 60)).state).toBe("awaiting_approval");
    expect(performance.now() - before).toBeGreaterThanOrEqual(55);
    const waiting = service.waitForChange(agent, id, ["awaiting_approval"], 20_000);
    await service.approve(owner, id, quoteHash);
    expect((await waiting).state).not.toBe("awaiting_approval");
  });

  it("does not poll in a busy loop, and notices changes made by another process", async () => {
    const store = await memoryStore();
    const first = await harness({ store });
    const { id } = await askAndQuote(first.service);
    let reads = 0;
    const get = store.get.bind(store);
    store.get = (wanted) => ((reads += 1), get(wanted));
    const waiting = first.service.waitForChange(agent, id, ["awaiting_approval"], 20_000);
    const second = await harness({ store });
    await second.service.decline(owner, id);
    expect((await waiting).state).toBe("abandoned");
    expect(reads).toBeLessThan(12);
  });

  it("lets go of its waiters when the service stops", async () => {
    const { service } = await harness();
    const { id } = await askAndQuote(service);
    const waiting = service.waitForChange(agent, id, ["awaiting_approval"], 60_000);
    await service.stop();
    expect((await waiting).state).toBe("awaiting_approval");
  });
});

describe("metrics", () => {
  it("counts states, failures and rates over what was submitted", async () => {
    const { service, route } = await harness({ timing: { reconcileDeadlineMs: 20 } });
    expect(await service.metrics(owner)).toEqual({
      purchases: 0,
      byState: {},
      byFailure: {},
      submitted: 0,
      confirmedCompletionRate: null,
      cancelRate: null,
      unknownOutcomeRate: null,
      medianApprovalToConfirmedMs: null,
    });
    await buy(service);
    route.script = { execute: submitting(() => ({ kind: "failed", failure: { code: "PAYMENT_DECLINED", message: "no" } })) };
    await buy(service);
    route.script = { execute: submitting(() => ({ kind: "confirmed", order: orderFor({ status: "cancelled" }) })) };
    await buy(service);
    route.script = { execute: submitting(() => ({ kind: "uncertain", detail: "lost" })), inspect: () => ({ kind: "none", conclusive: false, detail: "processing" }) };
    await buy(service);
    route.script = { quote: () => ({ kind: "failed", failure: { code: "OUT_OF_STOCK", message: "gone" } }) };
    await reach(service, (await ask(service)).id, "failed");
    const metrics = await service.metrics(owner);
    expect(metrics).toMatchObject({
      purchases: 5,
      byState: { confirmed: 1, failed: 2, cancelled: 1, handed_off: 1 },
      byFailure: { PAYMENT_DECLINED: 1, OUT_OF_STOCK: 1 },
      submitted: 4,
      confirmedCompletionRate: 0.25,
      cancelRate: 0.25,
      unknownOutcomeRate: 0.25,
    });
    expect(metrics.medianApprovalToConfirmedMs).toBeGreaterThan(0);
  });
});

describe("configuration", () => {
  it("refuses merchants, caps and timings that make no sense", async () => {
    const store = await memoryStore();
    await expect(harness({ store, merchants: [merchant, merchant] })).rejects.toThrow("unique");
    await expect(harness({ store, merchants: [{ ...merchant, origin: "http://shop.example.com" }] })).rejects.toThrow("origin");
    await expect(harness({ store, policy: { dailyCap: 1.5 } })).rejects.toThrow("dailyCap");
    await expect(harness({ store, timing: { walletPollMs: 0 } })).rejects.toThrow("walletPollMs");
  });

  it("returns copies of its merchants", async () => {
    const { service } = await harness();
    service.merchants()[0]?.paymentOrigins.push("http://localhost:4302");
    expect(service.merchants()).toEqual([merchant]);
  });
});
