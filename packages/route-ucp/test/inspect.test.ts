import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FailureCode, RouteState } from "@browsernet/contracts";
import { drop, json, line, problem, startFakeMerchant, totals, type FakeMerchant, type Step } from "./fake-merchant.ts";
import { createContext, createFastRoute, createHooks } from "./helpers.ts";

const CRASH = new Error("the process died");

let fake: FakeMerchant;
let submitted: RouteState;
let committedAt: number;

/** Leaves the merchant and the stored state as a crash between `commitSubmit` and the request would. */
beforeEach(async () => {
  fake = await startFakeMerchant();
  const route = createFastRoute();
  const context = createContext(fake.merchant);
  const result = await route.quote(context);
  if (result.kind !== "quoted") throw new Error("The fake merchant gave no quote");
  const hooks = createHooks(result.quote, fake.merchant, { commitSubmit: () => Promise.reject(CRASH) });
  committedAt = Date.now();
  await expect(route.execute(context, result.quote, result.routeState, hooks)).rejects.toBe(CRASH);
  submitted = hooks.committed[0]?.routeState ?? {};
  fake.requests.length = 0;
});

afterEach(async () => {
  const keys = new Set(fake.sent("complete").map(({ headers, body }) => `${String(headers["idempotency-key"])} ${body}`));
  expect(keys.size).toBeLessThanOrEqual(1);
  await fake.close();
});

/** A new route has no memory, like a process that has just started. */
const inspect = (options: Parameters<typeof createFastRoute>[0] = {}, state = submitted) => createFastRoute(options).inspect(createContext(fake.merchant), state);
const later = (ms: number) => ({ clock: () => new Date(committedAt + ms) });
const showing = (changes: object): Step => () => fake.view(changes);

describe("a submission that has an order", () => {
  it("reports it", async () => {
    fake.placeOrder();
    expect(await inspect()).toEqual({
      kind: "order",
      order: { id: "ord_one", permalinkUrl: `${fake.origin}/orders/ord_one`, status: "placed", total: 5036, currency: "USD", refunded: 0 },
    });
    expect(fake.sent("complete")).toHaveLength(0);
  });

  it("reports a cancellation and only completed refunds", async () => {
    fake.placeOrder();
    fake.order.status = "cancelled";
    fake.order.adjustments = [
      { type: "cancellation", status: "completed" },
      { type: "refund", status: "completed", totals: [{ type: "tax", amount: -36 }, { type: "total", amount: -3000 }] },
      { type: "refund", status: "completed", totals: [{ type: "total", amount: -2036 }] },
      { type: "refund", status: "pending", totals: [{ type: "total", amount: -1 }] },
    ];
    expect(await inspect()).toMatchObject({ kind: "order", order: { status: "cancelled", total: 5036, refunded: 5036 } });
  });

  it("reads an order that has only the fields of the UCP schema, which has no order status", async () => {
    fake.placeOrder();
    delete fake.order.status;
    fake.order.line_items = [{ id: "li_1", item: { id: "SKU-1" }, quantity: { original: 1, total: 0, fulfilled: 0 }, totals: [], status: "removed" }];
    fake.order.adjustments = [
      { id: "adj_1", type: "cancellation", status: "completed", occurred_at: "2026-11-25T10:00:00Z", description: "Could not verify the order" },
      { id: "adj_2", type: "refund", status: "completed", occurred_at: "2026-11-25T10:00:00Z", totals: [{ type: "total", amount: -5036 }] },
    ];
    expect(await inspect()).toMatchObject({ kind: "order", order: { status: "cancelled", refunded: 5036 } });
  });

  it("does not take a partial cancellation or a full return for a cancelled order", async () => {
    fake.placeOrder();
    delete fake.order.status;
    fake.order.line_items = [{ status: "removed" }, { status: "processing" }];
    fake.order.adjustments = [{ type: "cancellation", status: "completed" }];
    expect(await inspect()).toMatchObject({ order: { status: "placed" } });
    fake.order.line_items = [{ status: "removed" }];
    fake.order.adjustments = [{ type: "return", status: "completed" }, { type: "cancellation", status: "pending" }];
    expect(await inspect()).toMatchObject({ order: { status: "placed" } });
  });

  const known = { id: "ord_one", permalinkUrl: "http://localhost/", status: "placed", total: 5036, currency: "USD", refunded: 0 } as const;
  const lookUp = () => createFastRoute().inspect(createContext(fake.merchant, { order: known }), submitted);

  it("finds a cancellation after the merchant has dropped the checkout", async () => {
    fake.placeOrder();
    fake.always("get", ({ reply }) => reply.code(404).send({ code: "not_found", content: "Gone" }));
    fake.order.status = "cancelled";
    fake.order.adjustments = [{ type: "cancellation", status: "completed", description: " Could not verify the order " }];
    expect(await lookUp()).toMatchObject({ kind: "order", order: { status: "cancelled", cancelReason: "Could not verify the order" } });
  });

  it("never takes a finished checkout as news about the order", async () => {
    fake.placeOrder();
    fake.always("order", ({ reply }) => reply.code(503).send({ code: "busy", content: "Later" }));
    expect(await lookUp()).toMatchObject({ kind: "none", conclusive: false });
    expect(fake.sent("complete")).toHaveLength(0);
  });

  const event = (type: string, hour: number, extra: object = {}) => ({ id: `${type}_${hour}`, type, occurred_at: `2026-11-25T${hour}:00:00Z`, line_items: [], ...extra });
  const parcel = { tracking_number: "TRK-A", tracking_url: "https://carrier.example/TRK-A", carrier: "Post" };
  it.each<[string, unknown, string[], object | undefined]>([
    ["nothing before anything is sent", [event("processing", 10)], ["processing"], undefined],
    ["nothing for a type it does not know", [event("drone_launched", 10)], ["processing"], undefined],
    ["nothing when the events cannot be read", "soon", ["processing"], undefined],
    ["a parcel with its tracking", [event("shipped", 10, parcel)], ["fulfilled"], { status: "shipped", carrier: "Post", trackingNumber: "TRK-A", trackingUrl: "https://carrier.example/TRK-A" }],
    ["the newest event, whatever the order of the list", [event("delivered", 12), event("shipped", 10, parcel)], ["fulfilled"], { status: "delivered", trackingNumber: "TRK-A" }],
    ["no delivery while another parcel is on its way", [event("delivered", 12, parcel), event("shipped", 11, { tracking_number: "TRK-B" })], ["fulfilled"], { status: "shipped", trackingNumber: "TRK-B" }],
    ["no delivery while an item is still to be sent", [event("delivered", 12, parcel)], ["fulfilled", "processing"], { status: "shipped" }],
    ["a problem before anything else", [event("undeliverable", 11, parcel), event("shipped", 12, { tracking_number: "TRK-B" })], ["fulfilled"], { status: "problem", trackingNumber: "TRK-A" }],
    ["a parcel without its broken link", [event("shipped", 10, { ...parcel, tracking_url: "nowhere" })], ["fulfilled"], { status: "shipped", trackingNumber: "TRK-A" }],
  ])("reports %s", async (_what, events, lineStatuses, shipment) => {
    fake.placeOrder();
    fake.order.fulfillment = { events };
    fake.order.line_items = lineStatuses.map((status) => ({ status }));
    const seen = await inspect();
    if (seen.kind !== "order") throw new Error("no order");
    if (shipment === undefined) expect(seen.order.shipment).toBeUndefined();
    else expect(seen.order.shipment).toMatchObject(shipment);
  });

  it("still reports it long after the replay window", async () => {
    fake.placeOrder();
    expect(await inspect(later(30 * 24 * 3_600_000))).toMatchObject({ kind: "order" });
  });
});

describe("a submission without an answer", () => {
  it("is completed by the identical request shortly after a crash", async () => {
    expect(await inspect()).toMatchObject({ kind: "order", order: { id: "ord_one" } });
    const { submission } = submitted as { submission: { idempotencyKey: string; body: string } };
    expect(fake.sent("complete").map(({ headers, body }) => [headers["idempotency-key"], body])).toEqual([[submission.idempotencyKey, submission.body]]);
    expect(fake.placed).toHaveLength(1);
    expect(fake.requests.map(({ operation }) => operation)).toEqual(["get", "get", "complete", "order"]);
  });

  it("places one order however often it is inspected", async () => {
    await inspect();
    await Promise.all([inspect(), inspect(), inspect()]);
    expect(fake.placed).toHaveLength(1);
  });

  it("is never bought once the window has closed", async () => {
    expect(await inspect(later(61_000))).toEqual({ kind: "none", conclusive: false, detail: expect.stringContaining("unpaid") });
    expect(fake.sent("complete")).toHaveLength(0);
  });

  it("is never bought at a changed price or with changed items", async () => {
    const changes = [
      { line_items: [line({ price: 4900 })], totals: totals({ subtotal: 4900 }) },
      { line_items: [line({ sku: "SKU-2" })] },
      { currency: "CAD" },
      { totals: [] },
    ];
    for (const change of changes) {
      fake.always("get", showing(change));
      expect(await inspect()).toMatchObject({ kind: "none", conclusive: false });
    }
    // A change between the two looks counts too.
    fake.next("get", ({ normal }) => normal(), showing(changes[0] ?? {}));
    expect(await inspect()).toMatchObject({ kind: "none", conclusive: false });
    expect(fake.sent("complete")).toHaveLength(0);
  });

  it("is replayed twice at most by one process", async () => {
    fake.always("complete", drop);
    const route = createFastRoute();
    for (let i = 0; i < 5; i += 1) {
      expect(await route.inspect(createContext(fake.merchant), submitted)).toMatchObject({ kind: "none", conclusive: false });
    }
    expect(fake.sent("complete")).toHaveLength(2);
  });

  it("stays open when the key was used for another body", async () => {
    fake.always("complete", json({}, 409));
    const route = createFastRoute();
    for (let i = 0; i < 3; i += 1) {
      expect(await route.inspect(createContext(fake.merchant), submitted)).toMatchObject({ kind: "none", conclusive: false });
    }
    expect(fake.sent("complete")).toHaveLength(1);
  });

  it("is not replayed after the merchant has answered it in this process", async () => {
    const route = createFastRoute();
    fake.next("get", showing({ status: "requires_escalation", messages: [problem("authentication_required")] }));
    expect(await route.inspect(createContext(fake.merchant), submitted)).toMatchObject({ kind: "handoff" });
    expect(await route.inspect(createContext(fake.merchant), submitted)).toMatchObject({ kind: "none", conclusive: false });
    expect(fake.sent("complete")).toHaveLength(0);
  });

  it("sends nothing after an abort", async () => {
    const controller = new AbortController();
    fake.next("get", ({ normal }) => {
      setImmediate(() => controller.abort());
      return normal();
    });
    const result = await createFastRoute({ timing: { pollInitialMs: 60_000 } }).inspect(createContext(fake.merchant, { signal: controller.signal }), submitted);
    expect(result).toMatchObject({ kind: "none", conclusive: false });
    expect(fake.sent("complete")).toHaveLength(0);
  });
});

describe("what Get Checkout says", () => {
  it.each<[string, () => Step, FailureCode, object?]>([
    ["declined", () => showing({ status: "incomplete", messages: [problem("payment_declined")] }), "PAYMENT_DECLINED"],
    ["declined and payable", () => showing({ messages: [problem("payment_declined")] }), "PAYMENT_DECLINED"],
    [
      "repriced",
      () => showing({ status: "incomplete", totals: totals({ tax: 400 }), messages: [problem("total_changed")] }),
      "TOTAL_MISMATCH",
      { expected: "$50.36", observed: "$51.00" },
    ],
    ["canceled", () => showing({ status: "canceled" }), "NO_ORDER_FOUND"],
  ])("is conclusive when it is %s", async (_name, step, code, extra = {}) => {
    fake.next("get", step());
    expect(await inspect()).toEqual({ kind: "none", conclusive: true, detail: expect.any(String), failure: expect.objectContaining({ code, ...extra }) });
    expect(fake.sent("complete")).toHaveLength(0);
  });

  it.each<[string, () => Step]>([
    ["in progress", () => showing({ status: "complete_in_progress" })],
    ["incomplete without a reason", () => showing({ status: "incomplete" })],
    ["gone", () => json({}, 404)],
    ["refused", () => json({}, 403)],
    ["unreachable", () => drop],
    ["an error", () => json({ ucp: { status: "error" }, messages: [problem("payment_declined")] })],
    ["another checkout", () => showing({ id: "chk_other", status: "canceled" })],
  ])("is not conclusive when it is %s", async (_name, step) => {
    fake.always("get", step());
    expect(await inspect()).toMatchObject({ kind: "none", conclusive: false });
    expect(fake.sent("complete")).toHaveLength(0);
  });

  it.each([
    ["authentication_required", "THREE_DS_REQUIRED"],
    ["manual_review", "BUYER_INPUT_REQUIRED"],
  ])("hands off for %s", async (code, reason) => {
    const continueUrl = `${fake.origin}/checkout/chk_one`;
    fake.next("get", showing({ status: "requires_escalation", messages: [problem(code)], continue_url: continueUrl }));
    expect(await inspect()).toMatchObject({ kind: "handoff", handoff: { reason, continueUrl } });
  });
});

describe("a state without a submission", () => {
  it("is only looked at", async () => {
    const { submission: _dropped, ...quoted } = submitted;
    expect(await inspect({}, quoted)).toMatchObject({ kind: "none", conclusive: false });
    expect(fake.requests.map(({ operation }) => operation)).toEqual(["get"]);
  });

  it.each([{}, { sessionId: "chk_one", endpoint: "https://evil.example/ucp" }])("is not used when it is %j", async (state) => {
    expect(await inspect({}, state)).toMatchObject({ kind: "none", conclusive: false });
    expect(fake.requests).toHaveLength(0);
  });
});
