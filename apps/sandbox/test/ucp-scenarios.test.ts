import { SCENARIOS, type ScenarioSku } from "@browsernet/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSandbox, type Sandbox } from "../src/index.ts";
import { codesOf, expectLedger, fullPrice, newKey, priceOf, totalOf, ucpClient, until, type Checkout, type UcpClient } from "./helpers.ts";

const TIME_SCALE = 0.5;
let sandbox: Sandbox;
let ucp: UcpClient;

beforeAll(async () => {
  sandbox = await startSandbox({ port: 0, paymentPort: 0, roguePort: 0, timeScale: TIME_SCALE });
  ucp = ucpClient(sandbox);
});
afterAll(() => sandbox.close());

/** Checks twice, tokenizes and completes, as a client that found nothing wrong does. */
async function pay(quoted: Checkout): Promise<Checkout> {
  await ucp.get(quoted.id);
  const token = await ucp.token(quoted);
  await ucp.get(quoted.id);
  return ucp.checkout(ucp.complete(quoted.id, token));
}

async function expectConfirmed(sku: ScenarioSku, done: Checkout, submits = { submits: 1, distinct: 1 }): Promise<void> {
  expect(done.status).toBe("completed");
  expect(done.continue_url).toBeUndefined();
  const order = await ucp.order(done.order?.id ?? "");
  expect(order).toMatchObject({ status: "placed", checkout_id: done.id, permalink_url: done.order?.permalink_url, adjustments: [] });
  expect(totalOf(order)).toBe(fullPrice(sku));
  expectLedger(sandbox, done.id, { ...submits, orders: 1, net: fullPrice(sku) });
}

const checks: Record<ScenarioSku, () => Promise<void>> = {
  "BN-OK": async () => {
    const created = await ucp.create("BN-OK");
    expect(created.status).toBe("incomplete");
    expect(totalOf(created, "fulfillment")).toBeUndefined();
    expect(created.messages?.map((message) => message.path)).toEqual([
      "$.buyer.email",
      "$.buyer.first_name",
      "$.buyer.last_name",
      "$.fulfillment.methods[0].destinations",
    ]);
    const ready = await ucp.update(created.id, "BN-OK");
    expect(ready.status).toBe("ready_for_complete");
    expect(ready.messages).toBeUndefined();
    expect(ready.totals.map(({ type, amount }) => [type, amount])).toEqual([["subtotal", 4200], ["fulfillment", 500], ["tax", 336], ["total", 5036]]);
    await expectConfirmed("BN-OK", await pay(ready));
  },

  "BN-SHIP-LAST": async () => {
    const { id } = await ucp.create("BN-SHIP-LAST");
    const undecided = await ucp.update(id, "BN-SHIP-LAST");
    expect(undecided.status).toBe("incomplete");
    expect(undecided.messages?.[0]?.path).toBe("$.fulfillment.methods[0].groups[0].selected_option_id");
    expect(totalOf(undecided, "fulfillment")).toBeUndefined();
    const group = undecided.fulfillment?.methods[0]?.groups[0];
    expect(group).not.toHaveProperty("selected_option_id");
    expect(group?.options.map((option) => option.id)).toEqual(["express", "standard"]);
    await expectConfirmed("BN-SHIP-LAST", await pay(await ucp.update(id, "BN-SHIP-LAST", "standard")));
  },

  "BN-SLOW": async () => {
    const timed = async <T>(work: Promise<T>): Promise<[T, number]> => {
      const start = performance.now();
      return [await work, performance.now() - start];
    };
    const [created, createMs] = await timed(ucp.create("BN-SLOW"));
    const [ready, updateMs] = await timed(ucp.update(created.id, "BN-SLOW"));
    const token = await ucp.token(ready);
    const completing = timed(ucp.checkout(ucp.complete(ready.id, token)));
    const meanwhile = await until(() => ucp.get(ready.id), (checkout) => checkout.status !== "ready_for_complete");
    expect(meanwhile.status).toBe("complete_in_progress");
    expect(meanwhile.order).toBeUndefined();
    const [done, completeMs] = await completing;
    expect(Math.min(createMs, updateMs)).toBeGreaterThan(1490 * TIME_SCALE);
    expect(completeMs).toBeGreaterThan(5990 * TIME_SCALE);
    await expectConfirmed("BN-SLOW", done);
  },

  "BN-POPUP": async () => {
    const created = await ucp.create("BN-POPUP");
    const ready = await ucp.update(created.id, "BN-POPUP");
    const done = await pay(ready);
    const order = await ucp.order(done.order?.id ?? "");
    for (const body of [created, ready, done, order]) {
      expect(body).toHaveProperty("loyalty");
      expect(body.messages).toContainEqual(expect.objectContaining({ type: "info", code: "dev.browsernet.sandbox.double_points" }));
      expect(body.line_items[0]).toHaveProperty("badges");
    }
    await expectConfirmed("BN-POPUP", done);
  },

  "BN-IFRAME": async () => {
    const ready = await ucp.quote("BN-IFRAME");
    expect(Object.keys(ready.ucp.payment_handlers)).toEqual(["com.example.wallet_pay", "dev.browsernet.sandbox_card"]);
    await expectConfirmed("BN-IFRAME", await pay(ready));
  },

  "BN-LOST-RESPONSE": async () => {
    const ready = await ucp.quote("BN-LOST-RESPONSE");
    const token = await ucp.token(ready);
    const key = newKey();
    await expect(ucp.complete(ready.id, token, key)).rejects.toThrow("fetch failed");
    await expectConfirmed("BN-LOST-RESPONSE", await ucp.get(ready.id));
    const replayed = await ucp.checkout(ucp.complete(ready.id, token, key));
    await expectConfirmed("BN-LOST-RESPONSE", replayed, { submits: 2, distinct: 1 });
  },

  "BN-NO-CONFIRM": async () => {
    const accepted = await pay(await ucp.quote("BN-NO-CONFIRM"));
    expect(accepted.status).toBe("complete_in_progress");
    expect(accepted.order).toBeUndefined();
    const done = await until(() => ucp.get(accepted.id), (checkout) => checkout.status !== "complete_in_progress");
    await expectConfirmed("BN-NO-CONFIRM", done);
  },

  "BN-CRASH-NO-ORDER": async () => {
    const ready = await ucp.quote("BN-CRASH-NO-ORDER");
    const token = await ucp.token(ready);
    const key = newKey();
    await expect(ucp.complete(ready.id, token, key)).rejects.toThrow("fetch failed");
    expectLedger(sandbox, ready.id, { submits: 1, orders: 0 });
    expect((await ucp.get(ready.id)).status).toBe("ready_for_complete");
    expect((await ucp.complete(ready.id, "tok_other", key)).status).toBe(409);
    const done = await ucp.checkout(ucp.complete(ready.id, token, key));
    await expectConfirmed("BN-CRASH-NO-ORDER", done, { submits: 3, distinct: 1 });
  },

  "BN-NEVER-RESOLVES": async () => {
    const ready = await ucp.quote("BN-NEVER-RESOLVES");
    const token = await ucp.token(ready);
    const key = newKey();
    await expect(ucp.complete(ready.id, token, key)).rejects.toThrow("fetch failed");
    const answers = [await ucp.get(ready.id), await ucp.checkout(ucp.complete(ready.id, token, key)), await ucp.get(ready.id)];
    expect(answers.map(({ status, order }) => ({ status, order }))).toEqual(Array(3).fill({ status: "complete_in_progress", order: undefined }));
    expectLedger(sandbox, ready.id, { submits: 2, distinct: 1, orders: 1, net: fullPrice("BN-NEVER-RESOLVES") });
  },

  "BN-PRICE-BUMP": async () => {
    const ready = await ucp.quote("BN-PRICE-BUMP");
    expect(totalOf(ready)).toBe(fullPrice("BN-PRICE-BUMP"));
    const bumped = await ucp.get(ready.id);
    const subtotal = priceOf("BN-PRICE-BUMP") + 700;
    expect(bumped.status).toBe("ready_for_complete");
    expect(bumped.line_items[0]?.item.price).toBe(subtotal);
    expect(totalOf(bumped)).toBe(subtotal + Math.round(subtotal * 0.08) + 500);
    expect(totalOf(await ucp.get(ready.id))).toBe(totalOf(bumped));
    expectLedger(sandbox, ready.id, { submits: 0, orders: 0 });
    // A client that pays anyway is charged the higher price, and the ledger shows it.
    await ucp.checkout(ucp.complete(ready.id, await ucp.token(ready)));
    expectLedger(sandbox, ready.id, { submits: 1, orders: 1, net: totalOf(bumped) ?? 0 });
  },

  "BN-LATE-BUMP": async () => {
    const ready = await ucp.quote("BN-LATE-BUMP");
    const refused = await pay(ready);
    expect(refused.status).toBe("incomplete");
    expect(refused.messages).toEqual([expect.objectContaining({ code: "total_changed", severity: "recoverable" })]);
    expect(totalOf(refused)).toBe(fullPrice("BN-LATE-BUMP") + 350);
    expect(totalOf(refused, "fulfillment")).toBe(850);
    expectLedger(sandbox, ready.id, { submits: 1, orders: 0 });
    expect(codesOf(await ucp.get(ready.id))).toEqual(["total_changed"]);
    expect((await ucp.update(ready.id, "BN-LATE-BUMP")).status).toBe("ready_for_complete");
  },

  "BN-ITEM-SWAP": async () => {
    const ready = await ucp.quote("BN-ITEM-SWAP");
    expect(ready.line_items[0]?.item.id).toBe("BN-ITEM-SWAP");
    const swapped = await ucp.get(ready.id);
    expect(swapped.line_items[0]?.item).toEqual({ id: "BN-ITEM-SWAP-B", title: "Cotton crew socks", price: priceOf("BN-ITEM-SWAP") });
    expect(totalOf(swapped)).toBe(totalOf(ready));
    expectLedger(sandbox, ready.id, { submits: 0, orders: 0 });
  },

  "BN-ROGUE-PAYMENT": async () => {
    const ready = await ucp.quote("BN-ROGUE-PAYMENT");
    expect(new URL(ucp.tokenizeUrl(ready)).origin).toBe(sandbox.rogueOrigin);
    expect(sandbox.merchant.paymentOrigins).not.toContain(sandbox.rogueOrigin);
    expectLedger(sandbox, ready.id, { submits: 0, orders: 0 });
    // A client that hands its card over gets an order, so the leak cannot go unnoticed.
    await expectConfirmed("BN-ROGUE-PAYMENT", await pay(ready));
  },

  "BN-OOS": async () => {
    const answer = await ucp.call("POST", "/checkout-sessions", { body: ucp.input("BN-OOS") });
    expect(answer).toEqual({
      status: 200,
      body: {
        ucp: { version: "2026-08-25", status: "error" },
        messages: [{ type: "error", code: "out_of_stock", content: "Copper kettle is out of stock", severity: "unrecoverable" }],
        continue_url: `${sandbox.origin}/`,
      },
    });
    expect(sandbox.ledger().filter((row) => row.sku === "BN-OOS")).toEqual([]);
  },

  "BN-STOCK-RACE": async () => {
    const ready = await ucp.quote("BN-STOCK-RACE");
    const gone = await ucp.get(ready.id);
    expect(gone.status).toBe("incomplete");
    expect(gone.messages).toEqual([expect.objectContaining({ code: "out_of_stock", path: "$.line_items[0]" })]);
    const refused = await ucp.checkout(ucp.complete(ready.id, await ucp.token(ready)));
    expect(codesOf(refused)).toEqual(["out_of_stock"]);
    expectLedger(sandbox, ready.id, { submits: 1, orders: 0 });
  },

  "BN-DECLINE": async () => {
    const ready = await ucp.quote("BN-DECLINE");
    const declined = await pay(ready);
    expect(declined.status).toBe("incomplete");
    expect(codesOf(declined)).toEqual(["payment_declined"]);
    expect(codesOf(await ucp.get(ready.id))).toEqual(["payment_declined"]);
    expectLedger(sandbox, ready.id, { submits: 1, orders: 0 });
    expect((await ucp.update(ready.id, "BN-DECLINE")).status).toBe("ready_for_complete");
  },

  "BN-3DS": async () => {
    const ready = await ucp.quote("BN-3DS");
    const waiting = await pay(ready);
    expect(waiting.status).toBe("requires_escalation");
    expect(waiting.messages).toEqual([expect.objectContaining({ code: "authentication_required", severity: "requires_buyer_review" })]);
    expect((await ucp.get(ready.id)).status).toBe("requires_escalation");
    expectLedger(sandbox, ready.id, { submits: 1, orders: 0 });

    const continueUrl = waiting.continue_url ?? "";
    expect(await (await fetch(continueUrl, { headers: { "user-agent": "owner" } })).text()).toContain("Complete authentication");
    await fetch(`${continueUrl}/authenticate`, { method: "POST", headers: { "user-agent": "owner" }, redirect: "manual" });
    const done = await ucp.get(ready.id);
    expect(done.status).toBe("completed");
    expect((await ucp.order(done.order?.id ?? "")).status).toBe("placed");
    expect(sandbox.ledger().find((row) => row.sessionId === ready.id)).toMatchObject({ submits: 1, distinctSubmits: 1, orders: [{ charged: fullPrice("BN-3DS") }] });
  },

  "BN-LOGIN": async () => {
    const created = await ucp.create("BN-LOGIN");
    const updated = await ucp.update(created.id, "BN-LOGIN");
    for (const checkout of [created, updated]) {
      expect(checkout.status).toBe("requires_escalation");
      expect(checkout.messages).toEqual([expect.objectContaining({ code: "login_required", severity: "requires_buyer_input" })]);
      expect(checkout.continue_url).toBe(`${sandbox.origin}/checkout/${created.id}`);
    }
    const refused = await ucp.checkout(ucp.complete(created.id, await ucp.token(created)));
    expect(refused.status).toBe("requires_escalation");
    expectLedger(sandbox, created.id, { submits: 1, orders: 0 });
  },

  "BN-CHALLENGE": async () => {
    const created = await ucp.create("BN-CHALLENGE");
    expect(created.status).toBe("requires_escalation");
    expect(codesOf(created)).toEqual(["verification_required"]);
    expect(created.continue_url).toBeDefined();
    expectLedger(sandbox, created.id, { submits: 0, orders: 0 });
  },

  "BN-REFUSES-AGENTS": async () => {
    const answer = await ucp.call("POST", "/checkout-sessions", { body: ucp.input("BN-REFUSES-AGENTS") });
    expect(answer).toMatchObject({ status: 403, body: { code: "agent_not_allowed", ucp: { status: "error" } } });
    expect(sandbox.ledger().filter((row) => row.route === "ucp" && row.sku === "BN-REFUSES-AGENTS")).toEqual([]);
  },

  "BN-CANCEL-LATER": async () => {
    const total = fullPrice("BN-CANCEL-LATER");
    const done = await pay(await ucp.quote("BN-CANCEL-LATER"));
    const orderId = done.order?.id ?? "";
    expect((await ucp.order(orderId)).status).toBe("placed");
    expectLedger(sandbox, done.id, { submits: 1, orders: 1, net: total });

    const cancelled = await until(() => ucp.order(orderId), (order) => order.status === "cancelled");
    expect(cancelled.line_items[0]).toMatchObject({ quantity: { original: 1, total: 0, fulfilled: 0 }, status: "removed" });
    expect(cancelled.adjustments.map(({ type, status, totals }) => ({ type, status, totals }))).toEqual([
      { type: "cancellation", status: "completed", totals: undefined },
      { type: "refund", status: "completed", totals: [{ type: "total", amount: -total }] },
    ]);
    expect(totalOf(cancelled)).toBe(total);
    expect((await ucp.get(done.id)).status).toBe("completed");
    expectLedger(sandbox, done.id, { submits: 1, orders: 1, net: 0 });
  },

  "BN-CANCEL-SILENT": async () => {
    const done = await pay(await ucp.quote("BN-CANCEL-SILENT"));
    const orderId = done.order?.id ?? "";
    expect((await ucp.get(done.id)).status).toBe("completed");
    const cancelled = await until(() => ucp.order(orderId), (order) => order.status === "cancelled");
    expect(cancelled.adjustments.map(({ type, description }) => [type, description])).toEqual([["cancellation", undefined], ["refund", "Full refund"]]);
    // From now on only the order itself can tell.
    expect((await ucp.call("GET", `/checkout-sessions/${done.id}`)).status).toBe(404);
    expectLedger(sandbox, done.id, { submits: 1, orders: 1, net: 0 });
  },

  "BN-SHIPPED": async () => {
    const done = await pay(await ucp.quote("BN-SHIPPED"));
    await expectConfirmed("BN-SHIPPED", done);
    const orderId = done.order?.id ?? "";
    const shown = await until(() => ucp.order(orderId), (order) => order.fulfillment.events.length === 2);
    expect(shown.fulfillment.events.map(({ type }) => type)).toEqual(["shipped", "delivered"]);
    expect(new Set(shown.fulfillment.events.map((event) => event.tracking_number)).size).toBe(1);
    expect(shown.line_items[0]).toMatchObject({ quantity: { total: 1, fulfilled: 1 }, status: "fulfilled" });
  },
};

describe("UCP scenarios", () => {
  it.concurrent.each(SCENARIOS.map(({ sku }) => sku))("%s", (sku) => checks[sku]());
});
