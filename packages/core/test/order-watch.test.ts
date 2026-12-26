import type { InspectResult, Order, RouteContext } from "@browsernet/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_TIMING } from "../src/timing.ts";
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
  harness,
  memoryStore,
  orderFor,
  otherAgent,
  owner,
  reach,
} from "./fakes.ts";

afterEach(cleanUp);

const DAY_MS = 86_400_000;
const showing = (order: Partial<Order>) => ({ inspect: (): InspectResult => ({ kind: "order", order: orderFor(order) }) });
const CANCELLED = showing({ status: "cancelled", refunded: 5036 });

describe("an order that the merchant cancels days later", () => {
  it("is noticed with the default watch time", async () => {
    let now = Date.now();
    const { service, route } = await harness({ clock: () => new Date(now), timing: { orderWatchForMs: undefined } });
    const { id } = await buy(service);
    now += 7 * DAY_MS;
    route.script = CANCELLED;
    expect(await reach(service, id, "cancelled")).toMatchObject({ order: { status: "cancelled", refunded: 5036 } });
    expect((await service.metrics(owner)).cancelRate).toBe(1);
  });

  it("is noticed after BrowserNet was off for days", async () => {
    const store = await memoryStore();
    let now = Date.now();
    const options = { store, clock: () => new Date(now), timing: { orderWatchForMs: undefined, orderWatchIntervalMs: undefined, orderWatchMaxIntervalMs: undefined } };
    const first = await harness(options);
    const { id } = await buy(first.service);
    await first.service.stop();
    now += 7 * DAY_MS;
    // With the real intervals, only a look that is due at once can be this fast.
    const second = await harness({ ...options, script: CANCELLED });
    await reach(second.service, id, "cancelled");
  });

  it("keeps the merchant's reason, now or when it follows, and records it", async () => {
    const { service, route } = await harness();
    const { id } = await buy(service);
    // A cancelled order is watched until the whole refund is there.
    route.script = showing({ status: "cancelled" });
    expect((await reach(service, id, "cancelled")).order).not.toHaveProperty("cancelReason");
    route.script = showing({ status: "cancelled", refunded: 5036, cancelReason: "Could not\u202e verify the order" });
    await eventually(async () => (await service.getPurchase(owner, id)).order?.cancelReason !== undefined, "the reason shows");
    expect((await service.getPurchase(owner, id)).order?.cancelReason).toMatch(/^Could not ?verify the order$/);
    expect((await auditOf(service, id)).types.at(-1)).toBe("order.cancel_reason");
  });
});

describe("looking at an order", () => {
  it("asks about the order on record", async () => {
    const seen: (Order | null)[] = [];
    const inspect = (ctx: RouteContext): InspectResult => (seen.push(ctx.order), { kind: "order", order: orderFor() });
    const { service } = await harness({ script: { inspect } });
    await buy(service);
    await eventually(() => seen.length > 0, "it looks");
    expect(seen[0]?.id).toBe("ORDER-A");
  });

  it("says when the merchant last answered, without filling the audit log", async () => {
    let now = Date.now();
    const { service, route } = await harness({ clock: () => new Date(now) });
    const { id } = await buy(service);
    const { types } = await auditOf(service, id);
    now += 1_000;
    const checkedAt = async () => (await service.getPurchase(owner, id)).orderCheckedAt;
    await eventually(async () => (await checkedAt()) === new Date(now).toISOString(), "the look is recorded");

    // An answer that says nothing about the order does not count as one.
    route.script = { inspect: () => ({ kind: "none", conclusive: false, detail: "no answer" }) };
    const looks = route.inspects.length;
    await eventually(() => route.inspects.length > looks + 1, "the running look ends");
    const last = await checkedAt();
    now += 1_000;
    const more = route.inspects.length;
    await eventually(() => route.inspects.length > more + 2, "it looks again");
    expect(await checkedAt()).toBe(last);
    expect(await auditOf(service, id)).toMatchObject({ types, intact: true });
  });

  it("looks less often as the order gets older", async () => {
    let now = Date.now();
    const { service, route } = await harness({ clock: () => new Date(now), timing: { orderWatchForMs: undefined, orderWatchMaxIntervalMs: undefined } });
    await buy(service);
    await eventually(() => route.inspects.length > 0, "it looks while the order is new");
    now += 5 * DAY_MS;
    await eventually(async () => {
      const looks = route.inspects.length;
      await new Promise((resolve) => setTimeout(resolve, 100));
      return route.inspects.length === looks;
    }, "it waits longer");
  });

  it("follows the parcel, and records each piece of news once", async () => {
    const { service, route } = await harness();
    const { id } = await buy(service);
    const status = async () => (await service.getPurchase(owner, id)).order?.shipment?.status;
    const parcel = { carrier: "Post\u0000", trackingNumber: "TRK-1", trackingUrl: "https://carrier.example/TRK-1" };
    route.script = showing({ shipment: { status: "shipped", ...parcel } });
    await eventually(async () => (await status()) === "shipped", "it was sent");
    // The parcel does not disappear when the merchant stops mentioning it.
    route.script = showing({});
    const looks = route.inspects.length;
    await eventually(() => route.inspects.length > looks + 2, "it looks again");
    expect(await status()).toBe("shipped");
    route.script = showing({ shipment: { status: "delivered", ...parcel } });
    await eventually(async () => (await status()) === "delivered", "it was delivered");
    expect((await service.getPurchase(owner, id)).order?.shipment).toEqual({ status: "delivered", carrier: "Post", trackingNumber: "TRK-1", trackingUrl: "https://carrier.example/TRK-1" });
    expect((await auditOf(service, id)).types.filter((type) => type.startsWith("order."))).toEqual(["order.shipped", "order.delivered"]);
  });

  it("records each new delivery estimate once", async () => {
    const { service, route } = await harness();
    const { id } = await buy(service);
    const order = async () => (await service.getPurchase(owner, id)).order;
    for (const arrival of ["Arrives in 5-8 business days", "Tue,\u0000 Jan 5"]) {
      route.script = showing({ arrival });
      await eventually(async () => (await order())?.arrival === arrival.replace("\u0000", ""), `${arrival} shows`);
    }
    // One that nobody gives any more would be a day that nobody stands by.
    route.script = showing({});
    await eventually(async () => (await order())?.arrival === undefined, "it is over");
    const looks = route.inspects.length;
    await eventually(() => route.inspects.length > looks + 2, "it looks again");
    expect((await auditOf(service, id)).types.filter((type) => type.startsWith("order."))).toEqual(["order.arrival_estimate", "order.arrival_estimate", "order.arrival_estimate_over"]);
  });

  it("keeps a tracking number that is as long as a card number", async () => {
    const { service, route } = await harness();
    const { id } = await buy(service);
    // The first passes the card checksum as a whole.
    for (const trackingNumber of ["4111111111111111", "9400111899223197428490"]) {
      route.script = showing({ shipment: { status: "shipped", trackingNumber } });
      await eventually(async () => (await service.getPurchase(owner, id)).order?.shipment?.trackingNumber === trackingNumber, `${trackingNumber} shows`);
    }
  });

  it("keeps the card out of what the merchant says, and still sees the cancellation", async () => {
    const { service, store, route } = await harness();
    const { id } = await buy(service);
    route.script = showing({
      status: "cancelled",
      refunded: 5036,
      cancelReason: `Card ${CARD_NUMBER} was refused`,
      shipment: { status: "problem", carrier: CARD_NUMBER, trackingNumber: CARD_NUMBER, trackingUrl: `https://carrier.example/${CARD_NUMBER}` },
    });
    await reach(service, id, "cancelled");
    expect(JSON.stringify([await store.get(id), await auditOf(service, id)])).not.toContain(CARD_NUMBER);
  });
});

describe("cautions before a purchase", () => {
  it("are empty for a first purchase", async () => {
    const { service } = await harness();
    expect((await askAndQuote(service)).cautions).toEqual([]);
  });

  it("name a recent purchase of the same item, but not to another agent", async () => {
    const { service } = await harness();
    const first = await buy(service);
    const caution = { code: "SIMILAR_PURCHASE", purchaseId: first.id, agentId: agent.id, state: "confirmed", at: first.createdAt };
    expect((await askAndQuote(service)).cautions).toEqual([caution]);

    const { id } = await ask(service, {}, otherAgent);
    expect((await reach(service, id, "awaiting_approval")).cautions).toMatchObject([{ code: "SIMILAR_PURCHASE" }]);
    expect((await service.getPurchase(otherAgent, id)).cautions).toEqual([]);
    expect((await service.listPurchases(otherAgent, {})).flatMap(({ cautions }) => cautions)).toEqual([]);
  });

  it("do not name another item, an old purchase, or one that bought nothing", async () => {
    let now = Date.now();
    const { service } = await harness({ clock: () => new Date(now) });
    const declined = await askAndQuote(service);
    await service.decline(owner, declined.id);
    expect((await askAndQuote(service)).cautions).toEqual([]);
    now += 8 * DAY_MS;
    expect((await askAndQuote(service)).cautions).toEqual([]);
  });

  it("say how often the merchant cancels", async () => {
    const { service, route } = await harness();
    route.script = CANCELLED;
    const { id } = await askAndApprove(service);
    await reach(service, id, "cancelled");
    route.script = {};
    await buy(service);
    expect((await askAndQuote(service)).cautions).toMatchObject([{ code: "SIMILAR_PURCHASE" }, { code: "MERCHANT_CANCELS_ORDERS", cancelled: 1, orders: 2 }]);
  });
});

describe("an owner who takes a while to approve in the wallet", () => {
  it("still gets the item, with the default time limits", async () => {
    let now = Date.now();
    const wallet = new FakeWallet();
    wallet.initial = "pending";
    const { service } = await harness({ wallet, clock: () => new Date(now), timing: { approvalTtlMs: undefined } });
    const { id } = await askAndApprove(service);
    await eventually(async () => (await service.getPurchase(owner, id)).walletApprovalUrl !== null, "the owner is asked");
    now += 25 * 60_000;
    wallet.setAll("approved");
    await reach(service, id, "confirmed");
    // The wallet's limit runs on the process clock, so it is compared here instead of waited for.
    expect(DEFAULT_TIMING.walletTimeoutMs).toBeGreaterThan(25 * 60_000);
    expect(DEFAULT_TIMING.walletTimeoutMs).toBeLessThan(DEFAULT_TIMING.approvalTtlMs);
  });
});

describe("a wallet that allows more than the approved total", () => {
  /** A wallet that adds a buffer, like Link does. */
  class BufferWallet extends FakeWallet {
    override async requestSpend(...args: Parameters<FakeWallet["requestSpend"]>) {
      const spend = await super.requestSpend(...args);
      return { ...spend, maxCharge: spend.amount + 1007 };
    }
  }

  it("is refused before any card is used", async () => {
    const { service, route } = await harness({ wallet: new BufferWallet() });
    const { id } = await askAndApprove(service);
    expect(await reach(service, id, "failed")).toMatchObject({ failure: { code: "WALLET_UNAVAILABLE" } });
    expect((await auditOf(service, id)).types).toContain("policy.spend_mismatch");
    expect(route.executes).toEqual([]);
  });

  it("is accepted from Link's test mode, and the owner is told the most it allows", async () => {
    const wallet = new BufferWallet();
    Object.assign(wallet, { kind: "link-test" });
    wallet.initial = "pending";
    const { service } = await harness({ wallet, route: new FakeRoute() });
    const { id } = await askAndApprove(service);
    await eventually(async () => (await service.getPurchase(owner, id)).walletApprovalUrl !== null, "the owner is asked");
    expect(await service.getPurchase(owner, id)).toMatchObject({ walletMaxCharge: 6043, approval: { total: 5036 } });
    wallet.setAll("approved");
    await reach(service, id, "confirmed");
  });
});
