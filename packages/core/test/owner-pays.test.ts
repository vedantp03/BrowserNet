import type { Caution, InspectResult, Merchant, ObservedCheckout, Order, OrderCandidate, Purchase, PurchaseRequest, PurchaseService, Quote, QuoteResult, Review, RouteContext } from "@browsernet/contracts";
import { MerchantSchema } from "@browsernet/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { agent, ask, auditOf, cleanUp, eventually, FakeRoute, harness, merchant, orderFor, otherAgent, owner, reach, request, totals, type Execute, type Harness, type HarnessOptions } from "./fakes.ts";

afterEach(cleanUp);

const STORE = "mugs.myshopify.com";
const SKU = "gid://shopify/ProductVariant/43712345678903";
const KEYED_LINK = `https://${STORE}/cart/c/abc?key=opens-the-checkout`;
const lines = [{ sku: SKU, title: "Mug - Blue", quantity: 1, unitPrice: 4200, imageUrl: "https://cdn.shopify.com/mug.jpg" }];

const review: Review = {
  summary: "**Pay $50.36?**\n\n- 1 x Mug",
  charges: [{ label: "Economy", amount: 500 }],
  shipTo: "1 Main St, Springfield, IL",
  delivery: { name: "Economy", detail: "5 to 8 days" },
  notices: ["Final sale."],
  policies: [{ title: "Refund policy", url: "https://mugs.example/refunds" }],
  productUrl: "https://mugs.example/products/mug?variant=43712345678903",
};

/** Like the catalog's own rule: any store there is, known by its domain alone. */
function findMerchant(id: string): Merchant | null {
  if (!id.endsWith(".myshopify.com")) return null;
  return { id, name: id, origin: `https://${id}`, paymentOrigins: [], routes: ["shop"], currency: "USD", mode: "live", payer: "owner" };
}

function quoted(ctx: RouteContext, changes: Partial<Extract<QuoteResult, { kind: "quoted" }>> = {}): QuoteResult {
  const now = Date.now();
  const quote: Quote = {
    merchantId: ctx.merchant.id,
    merchantOrigin: ctx.merchant.origin,
    route: "shop",
    lines,
    totals,
    currency: "USD",
    quotedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 3_600_000).toISOString(),
  };
  return { kind: "quoted", quote, routeState: { checkoutId: "gid://shopify/Checkout/abc?key=k" }, merchantName: "Mugs", review, cautions: [{ code: "MERCHANT_ASKS_MORE" }], ...changes };
}

const live = (changes: Partial<ObservedCheckout> = {}): ObservedCheckout => ({ merchantOrigin: `https://${STORE}`, paymentOrigin: `https://${STORE}`, lines, totals, currency: "USD", ...changes });

/** What the checkout says about everything but the money, as it was at the quote. */
const terms = (changes: Partial<Review> = {}, cautions: Caution[] = [{ code: "MERCHANT_ASKS_MORE" }]) => ({ review: { ...review, ...changes }, cautions });

const handOff: Execute = async (_ctx, hooks) => {
  await hooks.confirmHandoff(live(), terms());
  return { kind: "handoff", handoff: { reason: "OWNER_PAYMENT", message: "Pay at the store.", continueUrl: KEYED_LINK } };
};

const storeOrder = (changes: Partial<Order> = {}): Order => orderFor({ id: "#1042", permalinkUrl: `https://${STORE}/orders/abc?key=opens-the-order`, ...changes });

function shop(script: FakeRoute["script"] = {}, options: Omit<HarnessOptions, "script" | "route" | "routes"> = {}): Promise<Harness & { route: FakeRoute }> {
  const route = new FakeRoute({ quote: (ctx) => quoted(ctx), execute: handOff, inspect: () => ({ kind: "none", conclusive: false, detail: "not paid yet" }), ...script }, "shop");
  return harness({ route, routes: { shop: route }, findMerchant, ...options, policy: { anyMerchantPaidByOwner: true, ...options.policy } });
}

/** An order as the owner's history shows it: under an ID of its own, but with the store's number. */
const candidate = (number: string, changes: Partial<OrderCandidate> = {}, order: Partial<Order> = {}): OrderCandidate => ({
  order: storeOrder({ id: `history-${number}`, label: `#${number}`, permalinkUrl: `https://shop.app/orders/${number}`, ...order }),
  placedAt: new Date().toISOString(),
  items: "1 x Mug",
  exact: true,
  ...changes,
});

const wanted: Partial<PurchaseRequest> = { merchantId: STORE, sku: SKU };

async function askAndApprove(service: PurchaseService): Promise<Purchase> {
  const { id } = await ask(service, wanted);
  const { quoteHash } = await reach(service, id, "awaiting_approval");
  return service.approve(owner, id, quoteHash ?? "");
}

async function handedOver(service: PurchaseService): Promise<string> {
  const { id } = await askAndApprove(service);
  await reach(service, id, "handed_off");
  return id;
}

describe("a store that was not registered", () => {
  it("is quoted under its own name, with everything that the owner has to see", async () => {
    const { service } = await shop();
    const { id } = await ask(service, wanted);
    const purchase = await reach(service, id, "awaiting_approval");
    expect(purchase).toMatchObject({ merchantName: "Mugs", payer: "owner", review, cautions: [{ code: "MERCHANT_ASKS_MORE" }] });
    expect(purchase.quote?.lines).toEqual(lines);
  });

  it("is refused unless the owner allows such stores", async () => {
    const { service, route } = await shop({}, { policy: { anyMerchantPaidByOwner: false } });
    const { id } = await ask(service, wanted);
    expect((await reach(service, id, "failed")).failure?.code).toBe("MERCHANT_NOT_ALLOWED");
    expect(route.quotes).toEqual([]);
  });

  it.each([
    ["real money with a BrowserNet card", { mode: "live", payer: "browsernet", paymentOrigins: ["https://pay.example"] }],
    ["an origin for cards where the owner pays", { mode: "live", payer: "owner", paymentOrigins: ["https://pay.example"] }],
    ["another ID than the one asked for", { id: "other.myshopify.com" }],
  ])("does not exist when it comes with %s", async (_name, changes) => {
    const { service } = await shop({}, { findMerchant: (id) => ({ ...(findMerchant(id) ?? unreachable()), ...changes }) as Merchant });
    await expect(ask(service, wanted)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  });

  it("does not get to leave out part of a notice", async () => {
    const { service } = await shop({ quote: (ctx) => quoted(ctx, { review: { ...review, summary: "\u200b" } }) });
    const { id } = await ask(service, wanted);
    expect((await reach(service, id, "failed")).failure?.code).toBe("PROTOCOL_ERROR");
  });
});

function unreachable(): never {
  throw new Error("not a store");
}

describe("the owner's payment", () => {
  it("is handed over after the live checkout was compared, without asking the wallet", async () => {
    const { service, wallet } = await shop();
    const { id } = await askAndApprove(service);
    const purchase = await reach(service, id, "handed_off");
    expect(purchase.handoff).toMatchObject({ reason: "OWNER_PAYMENT", continueUrl: KEYED_LINK });
    expect(purchase).toMatchObject({ submittedAt: null, card: null });
    expect(wallet.requests).toEqual([]);
    const { types, events, intact } = await auditOf(service, id);
    expect(types).toEqual(["state.draft", "state.quoted", "state.awaiting_approval", "state.approved", "state.paying", "policy.handoff_confirmed", "state.handed_off"]);
    expect(intact).toBe(true);
    // The address and the links that open the checkout are for the owner's eyes, not for a log.
    expect(JSON.stringify(events)).not.toMatch(/Main St|key=/);
  });

  it.each([
    ["the total rose", { totals: { ...totals, shipping: 900, total: 5436 } }, "TOTAL_MISMATCH"],
    ["the item changed", { lines: [{ ...lines[0], sku: "gid://shopify/ProductVariant/1" }] as Quote["lines"] }, "ITEM_MISMATCH"],
    ["another store answered", { merchantOrigin: "https://other.myshopify.com" }, "MERCHANT_NOT_ALLOWED"],
  ])("is not asked for when %s", async (_name, changes, code) => {
    const { service } = await shop({
      execute: async (_ctx, hooks) => {
        await hooks.confirmHandoff(live(changes), terms());
        return { kind: "handoff", handoff: { reason: "OWNER_PAYMENT", message: "Pay at the store." } };
      },
    });
    const { id } = await askAndApprove(service);
    expect((await reach(service, id, "failed")).failure?.code).toBe(code);
  });

  it.each<[string, Partial<Review>, Caution[]]>([
    ["the address changed", { shipTo: "9 Other Road, Elsewhere" }, []],
    ["the address is gone", { shipTo: null }, []],
    ["the delivery changed", { delivery: { name: "Pickup at the store", detail: "" } }, []],
    ["the charges changed", { charges: [{ label: "Handling", amount: 500 }] }, []],
    ["there is a new notice", { notices: ["Final sale.", "Contains lead."] }, []],
    ["the store asks for something more", {}, [{ code: "MERCHANT_ASKS_MORE" }]],
  ])("is not asked for when the total is the same but %s", async (_name, changes, cautions) => {
    const { service } = await shop({
      quote: (ctx) => quoted(ctx, { cautions: [] }),
      execute: async (_ctx, hooks) => {
        await hooks.confirmHandoff(live(), terms(changes, cautions));
        return { kind: "handoff", handoff: { reason: "OWNER_PAYMENT", message: "Pay at the store.", continueUrl: KEYED_LINK } };
      },
    });
    const { id } = await askAndApprove(service);
    expect((await reach(service, id, "failed")).failure?.code).toBe("TERMS_CHANGED");
    expect(JSON.stringify([(await service.getPurchase(agent, id)).failure, (await auditOf(service, id)).events])).not.toMatch(/Other Road|Main St/);
  });

  it("does not mind a store that asks for less than before", async () => {
    const { service } = await shop({
      execute: async (_ctx, hooks) => {
        await hooks.confirmHandoff(live(), terms({ notices: [], delivery: { name: "Economy", detail: "4 to 7 days" }, summary: "Reworded." }, []));
        return { kind: "handoff", handoff: { reason: "OWNER_PAYMENT", message: "Pay at the store.", continueUrl: KEYED_LINK } };
      },
    });
    await handedOver(service);
  });

  it.each<[string, Awaited<ReturnType<Execute>>]>([
    ["for another reason than the owner's payment", { kind: "handoff", handoff: { reason: "BUYER_INPUT_REQUIRED", message: "Go on.", continueUrl: KEYED_LINK } }],
    ["without a page to pay on", { kind: "handoff", handoff: { reason: "OWNER_PAYMENT", message: "Pay." } }],
    ["with a page that anybody could change on its way", { kind: "handoff", handoff: { reason: "OWNER_PAYMENT", message: "Pay.", continueUrl: `http://${STORE}/cart` } }],
    ["as if it had been paid", { kind: "confirmed", order: storeOrder() }],
    ["as if it might have been paid", { kind: "uncertain", detail: "?" }],
  ])("is not handed over %s, and never counts as submitted", async (_name, result) => {
    const { service } = await shop({
      execute: async (_ctx, hooks) => {
        await hooks.confirmHandoff(live(), terms());
        return result;
      },
    });
    const { id } = await askAndApprove(service);
    expect(await reach(service, id, "failed", "submitted", "handed_off")).toMatchObject({ state: "failed", failure: { code: "INTERNAL" }, submittedAt: null, order: null });
  });

  it("is not asked for by an adapter that skipped the comparison", async () => {
    const { service } = await shop({ execute: async () => ({ kind: "handoff", handoff: { reason: "OWNER_PAYMENT", message: "Pay at the store.", continueUrl: KEYED_LINK } }) });
    const { id } = await askAndApprove(service);
    const purchase = await reach(service, id, "failed");
    expect(purchase).toMatchObject({ failure: { code: "INTERNAL" }, handoff: null });
  });

  it("never gives an adapter a card, and never lets the owner pay where BrowserNet does", async () => {
    const { service, wallet } = await shop({
      execute: async (_ctx, hooks) => {
        await hooks.authorizePayment(live());
        return { kind: "uncertain", detail: "" };
      },
    });
    const { id } = await askAndApprove(service);
    await reach(service, id, "submitted", "failed", "handed_off");
    expect(wallet.credentials).toEqual([]);

    const sandbox = await harness({ script: { execute: async (_ctx, hooks) => (await hooks.confirmHandoff(live(), terms()), { kind: "handoff", handoff: { reason: "OWNER_PAYMENT", message: "Pay." } }) } });
    const other = await ask(sandbox.service);
    const { quoteHash } = await reach(sandbox.service, other.id, "awaiting_approval");
    await sandbox.service.approve(owner, other.id, quoteHash ?? "");
    expect((await reach(sandbox.service, other.id, "failed")).failure?.code).toBe("INTERNAL");
  });
});

describe("what an agent sees of it", () => {
  it("leaves out the address and every link that opens the checkout or the order", async () => {
    let paid = false;
    const { service } = await shop({ inspect: () => (paid ? { kind: "order", order: storeOrder() } : { kind: "none", conclusive: false, detail: "not paid yet" }) });
    const { id } = await askAndApprove(service);
    await reach(service, id, "handed_off");
    const waiting = await service.getPurchase(agent, id);
    expect(waiting.handoff).toEqual({ reason: "OWNER_PAYMENT", message: "Pay at the store." });
    expect(waiting.review).toBeNull();
    paid = true;
    await reach(service, id, "confirmed");
    for (const seen of [await service.getPurchase(agent, id), ...(await service.listPurchases(agent)), await service.receipt(agent, id)]) {
      expect(JSON.stringify(seen)).not.toMatch(/Main St|key=/);
      expect(seen.order?.permalinkUrl).toBe(`https://${STORE}`);
    }
    expect((await service.getPurchase(owner, id)).order?.permalinkUrl).toContain("key=opens-the-order");
    await expect(service.getPurchase(otherAgent, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("leaves out the parcel's link, the owner's other orders and what the merchant wrote about a failure", async () => {
    let seen: InspectResult = { kind: "none", conclusive: false, detail: "", candidates: [candidate("other")] };
    const { service } = await shop({ inspect: () => seen });
    const id = await handedOver(service);
    await eventually(async () => (await service.getPurchase(owner, id)).candidates.length === 1, "a candidate");
    expect((await service.getPurchase(agent, id)).candidates).toEqual([]);
    seen = { kind: "order", order: storeOrder({ shipment: { status: "shipped", carrier: "Post", trackingNumber: "1Z", trackingUrl: "https://post.example/1Z?key=opens-the-parcel" } }) };
    await reach(service, id, "confirmed");
    expect((await service.getPurchase(agent, id)).order?.shipment).toEqual({ status: "shipped", carrier: "Post", trackingNumber: "1Z" });
    expect((await service.getPurchase(owner, id)).order?.shipment?.trackingUrl).toContain("key=");

    const refused = await shop({ quote: () => ({ kind: "failed", failure: { code: "MERCHANT_ERROR", message: "The store refused.", observed: "No delivery to 1 Main St" } }) });
    const { id: failedId } = await ask(refused.service, wanted);
    await reach(refused.service, failedId, "failed");
    expect((await refused.service.getPurchase(agent, failedId)).failure).toEqual({ code: "MERCHANT_ERROR", message: "The store refused." });
    expect((await refused.service.getPurchase(owner, failedId)).failure?.observed).toContain("Main St");
  });
});

describe("play money at a real store", () => {
  it("hides from agents what the real checkout says, as it does where the owner pays", async () => {
    const failure = { code: "MERCHANT_ERROR", message: "The store refused.", observed: "No delivery to 1 Main St", continueUrl: `${MerchantSchema.parse(merchant).origin}/cart/c/abc?key=opens-the-checkout` } as const;
    const { service } = await harness({ script: { quote: () => ({ kind: "failed", failure }) } });
    const { id, payer } = await ask(service);
    expect(payer).toBe("browsernet");
    await reach(service, id, "failed");
    expect((await service.getPurchase(agent, id)).failure).toEqual({ code: "MERCHANT_ERROR", message: "The store refused." });
    expect((await service.getPurchase(owner, id)).failure).toEqual(failure);
  });
});

describe("waiting for the owner to pay", () => {
  it("finds the order, counts it as a payment and follows it to a cancellation", async () => {
    let seen: InspectResult = { kind: "none", conclusive: false, detail: "not paid yet" };
    const { service } = await shop({ inspect: () => seen });
    const { id } = await askAndApprove(service);
    await reach(service, id, "handed_off");
    seen = { kind: "order", order: storeOrder() };
    expect((await reach(service, id, "confirmed")).order?.id).toBe("#1042");
    expect(await service.metrics(owner)).toMatchObject({ submitted: 1, confirmedCompletionRate: 1, medianApprovalToConfirmedMs: null });
    seen = { kind: "order", order: storeOrder({ status: "cancelled", cancelReason: "Out of stock", refunded: totals.total }) };
    await reach(service, id, "cancelled");
    expect(await service.metrics(owner)).toMatchObject({ submitted: 1, cancelRate: 1 });

    const next = await ask(service, { ...wanted, sku: "gid://shopify/ProductVariant/43712345678904" });
    seen = { kind: "none", conclusive: false, detail: "" };
    const again = await service.waitForChange(owner, next.id, ["draft", "quoted"], 15_000);
    // The quote is for another item, so it fails, but only after nothing else stopped it.
    expect(again.failure?.code).toBe("ITEM_MISMATCH");
  });

  it("warns about a store that cancelled an order the owner had paid for", async () => {
    const { service } = await shop({ inspect: () => ({ kind: "order", order: storeOrder({ status: "cancelled", refunded: totals.total }) }) });
    const { id } = await askAndApprove(service);
    await reach(service, id, "cancelled");
    const { id: second } = await ask(service, wanted);
    expect((await reach(service, second, "awaiting_approval")).cautions).toContainEqual({ code: "MERCHANT_CANCELS_ORDERS", cancelled: 1, orders: 1 });
  });

  it("never takes silence for an answer, and gives an order time to show up once the checkout is over", async () => {
    let clock = Date.now();
    let seen: InspectResult = { kind: "none", conclusive: false, detail: "not paid yet" };
    const { service, route } = await shop({ inspect: () => seen }, { clock: () => new Date(clock) });
    const id = await handedOver(service);
    await eventually(() => route.inspects.length > 3, "several looks");
    expect((await service.getPurchase(owner, id)).state).toBe("handed_off");

    seen = { kind: "closed", detail: "the checkout expired", unpaid: true, candidates: [] };
    await eventually(async () => (await service.getPurchase(owner, id)).handoff?.reason === "CHECKOUT_OVER", "the news that the page is gone");
    const over = await service.getPurchase(owner, id);
    expect(over.handoff).not.toHaveProperty("continueUrl");
    expect(over.payableUntil).not.toBeNull();
    clock += 23 * 3_600_000;
    const looks = route.inspects.length;
    await eventually(() => route.inspects.length > looks + 2, "looks a day later");
    expect((await service.getPurchase(owner, id)).state).toBe("handed_off");

    // A history that cannot be read shows nothing, however late it is.
    seen = { kind: "closed", detail: "the checkout expired", unpaid: false };
    clock += 48 * 3_600_000;
    const more = route.inspects.length;
    await eventually(() => route.inspects.length > more + 2, "looks two days after that");
    expect((await service.getPurchase(owner, id)).state).toBe("handed_off");

    seen = { kind: "closed", detail: "the checkout expired", unpaid: true, candidates: [] };
    expect(await reach(service, id, "abandoned")).toMatchObject({ failure: null, order: null });
  });

  it("can be called off by the owner, but not by the agent", async () => {
    const { service } = await shop();
    const { id } = await askAndApprove(service);
    await reach(service, id, "handed_off");
    await expect(service.cancel(agent, id)).rejects.toMatchObject({ code: "WRONG_STATE" });
    expect((await service.cancel(owner, id)).state).toBe("abandoned");
  });

  it("asks the store once more before it is called off", async () => {
    let seen: InspectResult = { kind: "none", conclusive: false, detail: "" };
    const { service } = await shop({ inspect: () => seen }, { timing: { orderWatchIntervalMs: 600_000, orderWatchMaxIntervalMs: 600_000 } });
    const id = await handedOver(service);
    seen = { kind: "order", order: storeOrder() };
    await expect(service.cancel(owner, id)).rejects.toMatchObject({ code: "WRONG_STATE", message: expect.stringContaining("has an order") });
    expect(await service.getPurchase(owner, id)).toMatchObject({ state: "confirmed", order: { id: "#1042" } });
  });

  it("still finds out about a payment that was made right before it was called off", async () => {
    let seen: InspectResult = { kind: "none", conclusive: false, detail: "" };
    const contexts: (string | null)[] = [];
    const first = await shop({ inspect: (ctx) => (contexts.push(ctx.payableSince), seen) });
    const id = await handedOver(first.service);
    await first.service.cancel(owner, id);
    // By now, a matching order in the history may be one that the owner placed by hand instead.
    seen = { kind: "closed", detail: "", unpaid: false, candidates: [candidate("1042")] };
    await first.service.stop();
    expect(contexts[0]).not.toBeNull();
    const second = await shop({ inspect: (ctx) => (contexts.push(ctx.payableSince), seen) }, { store: first.store });
    await eventually(() => contexts.at(-1) === null, "a look that leaves the order history alone");
    expect((await second.service.getPurchase(owner, id)).state).toBe("abandoned");
    await second.service.stop();
    seen = { kind: "order", order: storeOrder() };
    const third = await shop({ inspect: () => seen }, { store: first.store });
    expect((await reach(third.service, id, "confirmed")).order?.id).toBe("#1042");
    expect((await auditOf(third.service, id)).intact).toBe(true);
  });

  it("looks as rarely as the route asks, and sooner when the owner wants to know", async () => {
    let clock = Date.now();
    const route = new FakeRoute({ quote: (ctx) => quoted(ctx), execute: handOff, inspect: () => ({ kind: "none", conclusive: false, detail: "" }) }, "shop");
    const slow = Object.assign(route, { inspectEvery: { checkoutMs: 3_600_000, orderMs: 3_600_000 } });
    const { service } = await harness({ route: slow, routes: { shop: slow }, findMerchant, policy: { anyMerchantPaidByOwner: true }, clock: () => new Date(clock) });
    const { id } = await askAndApprove(service);
    await eventually(() => route.inspects.length === 1, "the look right after the handoff");
    await expect(service.checkNow(agent, id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    clock += 60_000;
    await eventually(async () => {
      await service.checkNow(owner, id);
      return route.inspects.length === 2;
    }, "the look the owner asked for");
  });

  it("carries on after a restart", async () => {
    let seen: InspectResult = { kind: "none", conclusive: false, detail: "" };
    const first = await shop({ inspect: () => seen });
    const { id } = await askAndApprove(first.service);
    await reach(first.service, id, "handed_off");
    await first.service.stop();
    seen = { kind: "order", order: storeOrder() };
    const second = await shop({ inspect: () => seen }, { store: first.store });
    expect((await reach(second.service, id, "confirmed")).order?.id).toBe("#1042");
    expect(second.route.inspects[0]?.routeState).toEqual({ checkoutId: "gid://shopify/Checkout/abc?key=k" });
  });
});

describe("telling the owner's orders apart", () => {
  const nothing: InspectResult = { kind: "none", conclusive: false, detail: "" };
  const over = (...candidates: OrderCandidate[]): InspectResult => ({ kind: "closed", detail: "expired", unpaid: candidates.length === 0, candidates });

  /** Several purchases of the same item, each with an answer of its own. */
  async function several(count: number) {
    const answers = new Map<string, InspectResult>();
    const { service, route } = await shop({ inspect: ({ purchaseId }) => answers.get(purchaseId) ?? nothing });
    const ids: string[] = [];
    for (let i = 0; i < count; i++) ids.push(await handedOver(service));
    const settle = async (id: string, answer: InspectResult): Promise<Purchase> => {
      answers.set(id, answer);
      const looks = (): number => route.inspects.filter(({ purchaseId }) => purchaseId === id).length;
      const before = looks();
      await eventually(() => looks() > before + 2, "a few looks");
      return service.getPurchase(owner, id);
    };
    return { service, answers, ids: ids as [string, string], settle };
  }

  it("takes an order from the history only when the checkout is over and nothing else fits", async () => {
    const { settle, ids: [id] } = await several(1);
    expect(await settle(id, { ...nothing, candidates: [candidate("1")] })).toMatchObject({ state: "handed_off", candidates: [{ order: { label: "#1" } }] });
    expect(await settle(id, over(candidate("1"), candidate("2")))).toMatchObject({ state: "handed_off", handoff: { reason: "CHECKOUT_OVER" } });
    expect(await settle(id, over(candidate("1", { exact: false })))).toMatchObject({ state: "handed_off" });
    expect(await settle(id, over(candidate("1"), candidate("2", { exact: false })))).toMatchObject({ state: "confirmed", order: { label: "#1" }, candidates: [] });
  });

  it("does not report one purchase with the order of another", async () => {
    const { settle, ids: [first, second] } = await several(2);
    const paid = storeOrder({ id: "gid://shopify/Order/9001", label: "#9001" });
    expect((await settle(second, { kind: "order", order: paid })).state).toBe("confirmed");
    expect(await settle(first, { ...nothing, candidates: [candidate("9001")] })).toMatchObject({ state: "handed_off", candidates: [] });
    expect(await settle(first, over(candidate("9001")))).toMatchObject({ state: "handed_off", order: null, candidates: [] });
    // One that has no number could be the same one.
    expect(await settle(first, over(candidate("x", {}, { label: undefined } as Partial<Order>)))).toMatchObject({ state: "handed_off", candidates: [{ exact: true }] });
  });

  it("asks the owner when two paid purchases and two orders fit each other, and learns from the answer", async () => {
    const { service, settle, ids: [first, second] } = await several(2);
    const both = over(candidate("1"), candidate("2"));
    for (const id of [first, second]) expect(await settle(id, both)).toMatchObject({ state: "handed_off", candidates: [{}, {}] });
    await expect(service.claimOrder(agent, first, "history-1")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(service.claimOrder(owner, first, "history-3")).rejects.toMatchObject({ code: "WRONG_STATE" });
    const claimed = await service.claimOrder(owner, first, "history-1");
    expect(claimed).toMatchObject({ state: "confirmed", order: { label: "#1" } });
    expect((await service.claimOrder(owner, first, "history-1")).state).toBe("confirmed");
    // Only one order is left, so there is nothing to ask any more.
    expect(await reach(service, second, "confirmed")).toMatchObject({ order: { label: "#2" } });
    const { events, intact } = await auditOf(service, first);
    expect(events.find(({ type }) => type === "state.confirmed")).toMatchObject({ actor: "owner", data: { source: "owner" } });
    expect(intact).toBe(true);
  });

  it("does not hand a lone order to one of two purchases that wait for it", async () => {
    const { settle, ids: [first, second] } = await several(2);
    expect(await settle(first, over(candidate("1")))).toMatchObject({ state: "handed_off", candidates: [{ exact: true }] });
    expect(await settle(second, over(candidate("1")))).toMatchObject({ state: "handed_off" });
  });

  it("believes the checkout over the history, and records that two purchases have one order", async () => {
    const { service, settle, ids: [first, second] } = await several(2);
    await settle(first, { ...nothing, candidates: [candidate("7")] });
    await service.claimOrder(owner, first, "history-7");
    expect(await settle(second, { kind: "order", order: storeOrder({ id: "gid://shopify/Order/7", label: "#7" }) })).toMatchObject({ state: "confirmed" });
    expect((await auditOf(service, second)).events.find(({ type }) => type === "policy.order_claimed_twice")?.data).toMatchObject({ purchaseId: first });
  });

  it("replaces a name that was taken for a number, and never a number", async () => {
    const { settle, ids: [id] } = await several(1);
    const called = (label: string) => settle(id, { kind: "order", order: storeOrder({ id: "gid://shopify/Order/1", label }) });
    expect((await called("16 oz. Stoneware Mug")).order?.label).toBe("16 oz. Stoneware Mug");
    expect((await called("#1052")).order?.label).toBe("#1052");
    expect((await called("#9999")).order?.label).toBe("#1052");
  });

  it("does not take a guess that could just as well be about an equal purchase", async () => {
    const { settle, ids: [first, second] } = await several(2);
    const unnumbered = (id: string) => storeOrder({ id: `gid://shopify/Order/${id}`, label: undefined, permalinkUrl: `https://${STORE}/orders/${id}` });
    for (const [id, order] of [[first, "1"], [second, "2"]] as const) expect((await settle(id, { kind: "order", order: unnumbered(order) })).state).toBe("confirmed");
    // Shop shows one of the two orders so far, and nobody can tell whose it is.
    const seen = { ...unnumbered("2"), label: "#1001", status: "cancelled" as const };
    expect(await settle(second, { kind: "order", isGuess: true, order: seen })).toMatchObject({ state: "confirmed", order: { status: "placed" } });
    expect((await settle(second, { kind: "order", isGuess: true, order: seen })).order).not.toHaveProperty("label");
    // The checkout knows.
    expect((await settle(first, { kind: "order", order: { ...unnumbered("1"), label: "#1001" } })).order?.label).toBe("#1001");
    // By then, only one is left without a number.
    expect((await settle(second, { kind: "order", isGuess: true, order: { ...unnumbered("2"), label: "#1002" } })).order?.label).toBe("#1002");
  });

  it("does not follow somebody else's order for one without a number", async () => {
    const { service, answers, settle, ids: [first, second] } = await several(2);
    const { label: _, ...unnamed } = storeOrder({ id: "gid://shopify/Order/1", permalinkUrl: `https://${STORE}/` });
    await settle(first, { kind: "order", order: unnamed });
    await settle(second, { kind: "order", order: storeOrder({ id: "gid://shopify/Order/2", label: "#2" }) });
    const cancelled = { ...unnamed, label: "#2", status: "cancelled", refunded: totals.total } as const;
    expect(await settle(first, { kind: "order", order: cancelled })).toMatchObject({ state: "confirmed", order: { status: "placed" } });
    answers.set(first, { kind: "order", order: { ...cancelled, label: "#1" } });
    expect(await reach(service, first, "cancelled")).toMatchObject({ order: { label: "#1" } });
  });
});

it("accepts long order and tracking numbers that look like a card, because there is no card", async () => {
  const order = storeOrder({ id: "4242424242424242", shipment: { status: "shipped", trackingNumber: "4111111111111111" } });
  const { service } = await shop({ inspect: () => ({ kind: "order", order }) });
  const { id } = await askAndApprove(service);
  const purchase = await reach(service, id, "confirmed");
  expect(purchase.order).toMatchObject({ id: "4242424242424242", shipment: { trackingNumber: "4111111111111111" } });
  expect(JSON.stringify((await auditOf(service, id)).events)).not.toContain("4242424242424242");
});

it("knows which merchants may exist at all", () => {
  const good = findMerchant(STORE);
  expect(MerchantSchema.safeParse(good).success).toBe(true);
  for (const id of ["-a.example", "a..b", "a.", "UPPER.example", "a/b"]) expect(MerchantSchema.safeParse({ ...good, id }).success, id).toBe(false);
  expect(request.merchantId).toBe("sandbox");
});

it("stops an agent that asks for more than the owner can look at, but still answers its repeats", async () => {
  const { service } = await shop({}, { policy: { maxWaitingPerAgent: 2 } });
  const first = await service.requestPurchase(agent, { ...request, ...wanted }, "one");
  await service.requestPurchase(agent, { ...request, ...wanted }, "two");
  await expect(service.requestPurchase(agent, { ...request, ...wanted }, "three")).rejects.toMatchObject({ code: "TOO_MANY_WAITING" });
  expect((await service.requestPurchase(agent, { ...request, ...wanted }, "one")).id).toBe(first.id);
  await service.requestPurchase(otherAgent, { ...request, ...wanted }, "three");
  await reach(service, first.id, "awaiting_approval");
  await service.decline(owner, first.id);
  await service.requestPurchase(agent, { ...request, ...wanted }, "three");
});

it("stops an agent that opens checkouts and calls them off again without end", async () => {
  let clock = Date.now();
  const { service } = await shop({}, { policy: { maxRequestsPerHour: 2 }, clock: () => new Date(clock) });
  for (const key of ["one", "two"]) await service.cancel(agent, (await service.requestPurchase(agent, { ...request, ...wanted }, key)).id);
  await expect(service.requestPurchase(agent, { ...request, ...wanted }, "three")).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect((await service.requestPurchase(agent, { ...request, ...wanted }, "one")).state).toBe("abandoned");
  clock += 3_600_001;
  await service.requestPurchase(agent, { ...request, ...wanted }, "three");
});

it("warns about a request that was made at the same moment", async () => {
  const { service } = await shop();
  const both = await Promise.all([ask(service, wanted), ask(service, wanted, otherAgent)]);
  for (const { id } of both) expect((await reach(service, id, "awaiting_approval")).cautions).toContainEqual(expect.objectContaining({ code: "SIMILAR_PURCHASE" }));
});

it("does not approve against limits in another currency", async () => {
  const first = await shop();
  const { id } = await ask(first.service, wanted);
  const { quoteHash } = await reach(first.service, id, "awaiting_approval");
  await first.service.stop();
  const second = await shop({}, { store: first.store, policy: { currency: "JPY" } });
  await expect(second.service.approve(owner, id, quoteHash ?? "")).rejects.toMatchObject({ code: "WRONG_STATE" });
  expect((await second.service.getPurchase(owner, id)).failure?.code).toBe("TOTAL_MISMATCH");
});
