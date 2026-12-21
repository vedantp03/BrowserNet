import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BROWSERNET_USER_AGENT, CheckoutHalt, OrderSchema, type FailureCode, type Quote, type RouteAdapter, type RouteState } from "@browsernet/contracts";
import {
  CARD_NUMBER,
  drop,
  hang,
  json,
  line,
  problem,
  processThen,
  processThenDrop,
  raw,
  redirect,
  startFakeMerchant,
  totals,
  type FakeMerchant,
  type Step,
} from "./fake-merchant.ts";
import { createContext, createFastRoute, createHooks, CVC, failingFetch, type TestContext, type TestHooks } from "./helpers.ts";

let fake: FakeMerchant;
let route: RouteAdapter;
let context: TestContext;
let approved: Quote;
let routeState: RouteState;
let hooks: TestHooks;

beforeEach(async () => {
  fake = await startFakeMerchant();
  await prepare();
});

afterEach(async () => {
  const everything = JSON.stringify([context.notes, hooks.committed, hooks.authorized]);
  expect(everything).not.toContain(CARD_NUMBER);
  expect(JSON.stringify(context.notes)).not.toContain("tok_");
  // The card goes to the tokenize endpoint and nowhere else, whatever happened in the test.
  for (const request of fake.requests) {
    const holdsCard = JSON.stringify([request.path, request.headers, request.body]).includes(CARD_NUMBER);
    expect(holdsCard).toBe(request.server === "payment" && request.path === "/tokenize");
    expect(request.headers["user-agent"]).toBe(BROWSERNET_USER_AGENT);
  }
  // However often Complete was sent, it was one submission.
  expect(new Set(fake.sent("complete").map(({ headers, body }) => `${String(headers["idempotency-key"])} ${body}`)).size).toBeLessThanOrEqual(1);
  expect(fake.placed.length).toBeLessThanOrEqual(1);
  await fake.close();
});

async function prepare(options: Parameters<typeof createFastRoute>[0] = {}) {
  route = createFastRoute(options);
  context = createContext(fake.merchant);
  const result = await route.quote(context);
  if (result.kind !== "quoted") throw new Error("The fake merchant gave no quote");
  approved = result.quote;
  routeState = JSON.parse(JSON.stringify(result.routeState)) as RouteState;
  hooks = createHooks(approved, fake.merchant);
  fake.requests.length = 0;
}

async function execute() {
  const result = await route.execute(context, approved, routeState, hooks);
  expect(JSON.stringify(result)).not.toMatch(new RegExp(`${CARD_NUMBER}|tok_|Merchant text`));
  return result;
}

const placedOrder = () => ({ id: "ord_one", permalinkUrl: `${fake.origin}/orders/ord_one`, status: "placed", total: 5036, currency: "USD", refunded: 0 });
const failure = (code: FailureCode, extra = {}) => ({ kind: "failed", failure: expect.objectContaining({ code, ...extra }) });
const answer = (changes: object): Step => () => {
  Object.assign(fake.session, changes);
  return fake.view();
};
const operations = () => fake.requests.map(({ operation }) => operation);

describe("a payment without trouble", () => {
  it("looks, tokenizes, looks again, commits, submits once and reads the order", async () => {
    const order: string[] = [];
    hooks = createHooks(approved, fake.merchant, {
      commitSubmit: async () => {
        order.push(...operations(), "commit");
        fake.requests.length = 0;
      },
    });
    const result = await execute();
    expect(result).toEqual({ kind: "confirmed", order: placedOrder() });
    if (result.kind === "confirmed") OrderSchema.parse(result.order);
    expect([...order, ...operations()]).toEqual(["get", "tokenize", "get", "commit", "complete", "order"]);
  });

  it("sends the documented bodies", async () => {
    await execute();
    expect(JSON.parse(fake.sent("tokenize")[0]?.body ?? "")).toEqual({
      checkout_id: "chk_one",
      number: CARD_NUMBER,
      exp_month: 12,
      exp_year: 2030,
      cvc: CVC,
      name: "Ada Lovelace",
      postal_code: "62701",
    });
    expect(JSON.parse(fake.sent("complete")[0]?.body ?? "")).toEqual({
      payment: {
        instruments: [
          {
            id: "pi_1",
            handler_id: "card_1",
            type: "card",
            selected: true,
            display: { brand: "visa", last_digits: "1984" },
            credential: { type: "token", token: "tok_secret" },
          },
        ],
      },
    });
  });

  it("commits the exact request before it is sent", async () => {
    await execute();
    const [sent] = fake.sent("complete");
    expect(hooks.committed[0]?.routeState).toMatchObject({
      sessionId: "chk_one",
      submission: { idempotencyKey: sent?.headers["idempotency-key"], body: sent?.body, totals: { total: 5036 }, currency: "USD" },
    });
  });

  it("skips handlers it does not support", async () => {
    await execute();
    expect(hooks.authorized[0]?.paymentOrigin).toBe(fake.paymentOrigin);
    expect(fake.requests.some(({ server }) => server === "elsewhere")).toBe(false);
  });
});

describe("what is observed", () => {
  it("comes from a fresh Get Checkout each time, not from the quote", async () => {
    fake.next("get", ({ normal }) => normal(), () => fake.view({ line_items: [line({ title: "Renamed mug" })] }));
    await execute();
    expect(hooks.authorized[0]?.lines[0]?.title).toBe("Ceramic mug");
    expect(hooks.committed[0]?.observed.lines[0]?.title).toBe("Renamed mug");
  });

  it("lets a halt before the card pass through, with nothing tokenized", async () => {
    fake.next("get", answer({ line_items: [line({ price: 4900 })], totals: totals({ subtotal: 4900 }) }));
    await expect(execute()).rejects.toMatchObject({ name: "CheckoutHalt", failure: { code: "TOTAL_MISMATCH" } });
    expect(hooks.authorized[0]?.totals.subtotal).toBe(4900);
    expect(hooks.revealed()).toBe(0);
    expect(operations()).toEqual(["get"]);
  });

  it("lets a halt before the submission pass through, with nothing submitted", async () => {
    fake.next("get", ({ normal }) => normal(), answer({ line_items: [line({ sku: "SKU-2" })] }));
    await expect(execute()).rejects.toMatchObject({ failure: { code: "ITEM_MISMATCH" } });
    expect(operations()).toEqual(["get", "tokenize", "get"]);
  });

  it("does not submit when the durable record fails", async () => {
    hooks = createHooks(approved, fake.merchant, { commitSubmit: () => Promise.reject(new Error("database is down")) });
    await expect(execute()).rejects.toThrow("database is down");
    expect(fake.sent("complete")).toHaveLength(0);
  });
});

describe("the payment origin", () => {
  const useHandler = (url: string) => {
    fake.handlers["dev.browsernet.sandbox_card"] = [{ id: "card_1", version: "1", config: { tokenize_url: url } }];
  };

  it("is reported before the card is revealed, so that core can refuse it", async () => {
    useHandler(`${fake.elsewhere}/tokenize`);
    await expect(execute()).rejects.toMatchObject({ failure: { code: "PAYMENT_ORIGIN_NOT_ALLOWED" } });
    expect(hooks.authorized[0]?.paymentOrigin).toBe(fake.elsewhere);
    expect(hooks.revealed()).toBe(0);
  });

  it("is refused here as well when a hook lets it through", async () => {
    useHandler(`${fake.elsewhere}/tokenize`);
    const permissive = createHooks(approved, { ...fake.merchant, paymentOrigins: [fake.elsewhere] });
    hooks = createHooks(approved, fake.merchant, { authorizePayment: permissive.authorizePayment });
    expect(await execute()).toEqual(failure("PAYMENT_ORIGIN_NOT_ALLOWED", { observed: fake.elsewhere }));
    expect(permissive.revealed()).toBe(0);
  });

  it("must stay the same until the submission", async () => {
    fake.next("get", ({ normal }) => normal(), () => {
      useHandler(`${fake.origin}/tokenize`);
      return fake.view();
    });
    expect(await execute()).toEqual(failure("PROTOCOL_ERROR"));
    expect(hooks.committed).toHaveLength(0);
  });

  it.each(["javascript:alert(1)", "ftp://localhost/x", "nonsense"])("cannot be %s", async (url) => {
    useHandler(url);
    expect(await execute()).toEqual(failure("PROTOCOL_ERROR"));
    expect(hooks.authorized).toHaveLength(0);
  });
});

describe("tokenization", () => {
  it.each<[string, () => Step, FailureCode]>([
    ["a redirect", () => redirect(`${fake.elsewhere}/tokenize`), "MERCHANT_ERROR"],
    ["a redirect within the origin", () => redirect("/tokenize2", 308), "MERCHANT_ERROR"],
    ["a refused card", () => json({ code: "card_not_accepted", content: CARD_NUMBER }, 400), "MERCHANT_ERROR"],
    ["403", () => json({}, 403), "AGENT_REFUSED"],
    ["a dropped connection", () => drop, "MERCHANT_ERROR"],
    ["a web page", () => raw("<html>", "text/html"), "PROTOCOL_ERROR"],
    ["no token", () => json({ tok: 1 }), "PROTOCOL_ERROR"],
    ["the card number as the token", () => json({ token: "4000-0099-9000-1984" }), "PROTOCOL_ERROR"],
  ])("ends the attempt on %s, after one request", async (_name, step, code) => {
    fake.always("tokenize", step());
    expect(await execute()).toEqual(failure(code));
    expect(fake.requests.filter(({ server }) => server !== "shop")).toHaveLength(1);
    expect(fake.sent("complete")).toHaveLength(0);
  });
});

describe("a checkout that can no longer be paid", () => {
  const cases: [string, () => Step, unknown][] = [
    ["sold out", () => () => fake.view({ status: "incomplete", messages: [problem("out_of_stock")] }), failure("OUT_OF_STOCK")],
    ["sold out but still payable", () => () => fake.view({ messages: [problem("out_of_stock")] }), failure("OUT_OF_STOCK")],
    ["incomplete with a new total", () => () => fake.view({ status: "incomplete", totals: totals({ tax: 400 }) }), failure("TOTAL_MISMATCH", { expected: "$50.36", observed: "$51.00" })],
    ["incomplete for no reason", () => () => fake.view({ status: "incomplete" }), failure("MERCHANT_ERROR")],
    ["canceled", () => () => fake.view({ status: "canceled" }), failure("QUOTE_EXPIRED")],
    ["gone", () => json({ code: "not_found" }, 404), failure("QUOTE_EXPIRED")],
    ["past its expiry", () => () => fake.view({ expires_at: "2020-01-01T00:00:00Z" }), failure("QUOTE_EXPIRED")],
    ["completed by someone else", () => () => fake.view({ status: "completed" }), failure("PROTOCOL_ERROR")],
    ["without a total", () => () => fake.view({ totals: [] }), failure("PROTOCOL_ERROR")],
    ["refusing agents", () => json({}, 403), failure("AGENT_REFUSED")],
    ["unreachable", () => drop, failure("MERCHANT_ERROR")],
    ["an error without a checkout", () => json({ ucp: { status: "error" }, messages: [problem("gremlins")] }), failure("MERCHANT_ERROR")],
    [
      "waiting for the buyer",
      () => () => fake.view({ status: "requires_escalation", messages: [problem("pick_a_slot", "requires_buyer_input")], continue_url: `${fake.origin}/c/1` }),
      { kind: "handoff", handoff: expect.objectContaining({ reason: "BUYER_INPUT_REQUIRED", continueUrl: expect.stringMatching(/^http:\/\/localhost:\d+\/c\/1$/) }) },
    ],
  ];

  it.each(cases)("ends before the card when it is %s", async (_name, step, expected) => {
    fake.next("get", step());
    expect(await execute()).toEqual(expected);
    expect(hooks.revealed()).toBe(0);
  });

  it.each(cases)("ends before the submission when it is %s after tokenization", async (_name, step, expected) => {
    fake.next("get", ({ normal }) => normal(), step());
    expect(await execute()).toEqual(expected);
    expect(hooks.committed).toHaveLength(0);
    expect(fake.sent("complete")).toHaveLength(0);
  });
});

describe("a conclusive answer to Complete", () => {
  it.each<[string, () => Step, unknown]>([
    ["declined", () => answer({ status: "incomplete", messages: [problem("payment_declined")] }), failure("PAYMENT_DECLINED")],
    ["declined, still payable", () => answer({ messages: [problem("payment_declined")] }), failure("PAYMENT_DECLINED")],
    ["payment failed", () => answer({ status: "incomplete", messages: [problem("payment_failed")] }), failure("PAYMENT_DECLINED")],
    [
      "a new total",
      () => answer({ status: "incomplete", totals: totals({ fulfillment: 850 }), messages: [problem("total_changed")] }),
      failure("TOTAL_MISMATCH", { expected: "$50.36", observed: "$53.86" }),
    ],
    ["a new total under an unknown code", () => answer({ status: "incomplete", totals: totals({ tax: 0 }), messages: [problem("hm")] }), failure("TOTAL_MISMATCH", { observed: "$47.00" })],
    ["another currency", () => answer({ status: "incomplete", currency: "CAD", messages: [problem("hm")] }), failure("TOTAL_MISMATCH", { observed: "CA$50.36" })],
    ["sold out", () => answer({ status: "incomplete", totals: totals({ subtotal: 0 }), messages: [problem("out_of_stock")] }), failure("OUT_OF_STOCK")],
    ["an unknown problem", () => answer({ status: "incomplete", messages: [problem("hm")] }), failure("MERCHANT_ERROR")],
    ["incomplete and silent", () => answer({ status: "incomplete" }), failure("MERCHANT_ERROR")],
    ["canceled", () => answer({ status: "canceled" }), failure("NO_ORDER_FOUND")],
    ["an error without a checkout", () => json({ ucp: { status: "error" }, messages: [problem("payment_declined")] }), failure("PAYMENT_DECLINED")],
  ])("%s ends it after one request", async (_name, step, expected) => {
    fake.next("complete", step());
    expect(await execute()).toEqual(expected);
    expect(operations().slice(3)).toEqual(["complete"]);
  });

  it.each([
    ["authentication_required", "THREE_DS_REQUIRED"],
    ["manual_review", "BUYER_INPUT_REQUIRED"],
  ])("%s hands off with the continue_url", async (code, reason) => {
    const continueUrl = `${fake.origin}/checkout/chk_one`;
    fake.next("complete", answer({ status: "requires_escalation", messages: [problem(code, "requires_buyer_review")], continue_url: continueUrl }));
    expect(await execute()).toEqual({ kind: "handoff", handoff: { reason, message: expect.any(String), continueUrl } });
    expect(fake.sent("complete")).toHaveLength(1);
  });

  it("drops a continue_url that leads elsewhere", async () => {
    fake.next("complete", answer({ status: "requires_escalation", messages: [problem("authentication_required")], continue_url: "https://evil.example/3ds" }));
    expect(await execute()).toEqual({ kind: "handoff", handoff: { reason: "THREE_DS_REQUIRED", message: expect.any(String) } });
  });

  it.each<[number, FailureCode]>([
    [403, "AGENT_REFUSED"],
    [400, "MERCHANT_ERROR"],
    [404, "QUOTE_EXPIRED"],
  ])("HTTP %i is final once Get Checkout shows no order", async (status, code) => {
    fake.next("complete", json({}, status));
    expect(await execute()).toEqual(failure(code));
    expect(operations().slice(3)).toEqual(["complete", "get"]);
  });

  it("HTTP 403 is not final when the order exists after all", async () => {
    fake.next("complete", processThen(json({}, 403)));
    expect(await execute()).toMatchObject({ kind: "confirmed" });
  });
});

describe("a lost answer to Complete", () => {
  it.each<[string, () => Step]>([
    ["a dropped connection", () => drop],
    ["500", () => json({}, 500)],
    ["503 with a web page", () => raw("<html>", "text/html", 503)],
    ["malformed JSON", () => raw('{"status":"compl', "application/json")],
    ["the wrong content type", () => raw("OK", "text/plain")],
    ["a huge body", () => json({ padding: "x".repeat(1_100_000) })],
    ["a redirect", () => redirect("/ucp/elsewhere", 303)],
    ["another checkout", () => () => fake.view({ id: "chk_other", status: "incomplete" })],
    ["429", () => json({}, 429)],
  ])("%s after the order was placed is confirmed without a second request", async (_name, step) => {
    fake.next("complete", processThen(step()));
    expect(await execute()).toEqual({ kind: "confirmed", order: placedOrder() });
    expect(fake.sent("complete")).toHaveLength(1);
  });

  it("a slow answer counts as lost, and Get Checkout finds the order", async () => {
    await prepare({ timing: { completeTimeoutMs: 60 } });
    fake.next("complete", processThen(hang));
    expect(await execute()).toMatchObject({ kind: "confirmed" });
    expect(fake.sent("complete")).toHaveLength(1);
  });

  it("repeats the identical request when the first was dropped before processing", async () => {
    fake.next("complete", drop);
    expect(await execute()).toEqual({ kind: "confirmed", order: placedOrder() });
    // Two looks with a wait between them come before the replay.
    expect(operations().slice(3)).toEqual(["complete", "get", "get", "complete", "order"]);
    const [first, second] = fake.sent("complete");
    expect(second?.body).toBe(first?.body);
    expect(second?.headers["idempotency-key"]).toBe(first?.headers["idempotency-key"]);
    expect(fake.sent("tokenize")).toHaveLength(1);
  });

  it("stops after two replays when every request is dropped", async () => {
    await prepare({ timing: { recoverForMs: 400 } });
    fake.always("complete", drop);
    expect(await execute()).toMatchObject({ kind: "uncertain" });
    expect(fake.sent("complete")).toHaveLength(3);
    expect(fake.placed).toHaveLength(0);
  });

  it("stops at once when a replay finds the key used for another body", async () => {
    fake.always("complete", drop, json({ code: "idempotency_conflict" }, 409));
    expect(await execute()).toEqual({ kind: "uncertain", detail: expect.stringContaining("key") });
    expect(operations().slice(3)).toEqual(["complete", "get", "get", "complete"]);
  });

  it("does not take a refused replay for the fate of the first request", async () => {
    await prepare({ timing: { recoverForMs: 200 } });
    fake.always("complete", drop, json({}, 403));
    expect(await execute()).toMatchObject({ kind: "uncertain" });
    expect(fake.sent("complete")).toHaveLength(2);
  });

  it("accepts a decline that only Get Checkout reports", async () => {
    fake.next("complete", processThen(drop));
    fake.next("get", ({ normal }) => normal(), ({ normal }) => normal(), () => fake.view({ status: "incomplete", order: undefined, messages: [problem("payment_declined")] }));
    expect(await execute()).toEqual(failure("PAYMENT_DECLINED"));
    fake.placed.length = 0;
  });

  it("never repeats the request for a checkout that changed in the meantime", async () => {
    await prepare({ timing: { recoverForMs: 200 } });
    fake.next("complete", (reply) => {
      fake.session.line_items = [line({ price: 4900 })];
      fake.session.totals = totals({ subtotal: 4900 });
      return drop(reply);
    });
    expect(await execute()).toMatchObject({ kind: "uncertain" });
    expect(fake.sent("complete")).toHaveLength(1);
  });

  it.each<[string, () => Step]>([
    ["is unreachable", () => drop],
    ["no longer knows the checkout", () => json({}, 404)],
    ["refuses", () => json({}, 403)],
    ["answers with an error", () => json({ ucp: { status: "error" }, messages: [problem("out_of_stock")] })],
    ["says completed but names no order", () => () => fake.view({ status: "completed", order: undefined })],
    ["says incomplete without a reason", () => () => fake.view({ status: "incomplete", order: undefined })],
  ])("stays uncertain when Get Checkout then %s", async (_name, step) => {
    await prepare({ timing: { recoverForMs: 200 } });
    fake.next("complete", processThenDrop);
    fake.always("get", ({ normal }) => normal(), ({ normal }) => normal(), step());
    expect(await execute()).toMatchObject({ kind: "uncertain" });
    expect(fake.sent("complete")).toHaveLength(1);
  });
});

describe("complete_in_progress", () => {
  it("is polled and never submitted again", async () => {
    let looks = 0;
    fake.next("complete", answer({ status: "complete_in_progress" }));
    fake.always("get", ({ normal }) => normal(), ({ normal }) => normal(), ({ normal }) => {
      looks += 1;
      if (looks === 4) fake.placeOrder();
      return normal();
    });
    expect(await execute()).toEqual({ kind: "confirmed", order: placedOrder() });
    expect(looks).toBe(4);
    expect(fake.sent("complete")).toHaveLength(1);
  });

  it("stays uncertain when it never ends", async () => {
    await prepare({ timing: { recoverForMs: 200 } });
    fake.next("complete", processThen(drop));
    fake.always("get", ({ normal }) => normal(), ({ normal }) => normal(), () => fake.view({ status: "complete_in_progress", order: undefined }));
    expect(await execute()).toEqual({ kind: "uncertain", detail: expect.stringContaining("processing") });
    expect(fake.sent("complete")).toHaveLength(1);
  });

  it("rules out a replay even if the checkout becomes payable again", async () => {
    await prepare({ timing: { recoverForMs: 200 } });
    fake.next("complete", () => fake.view({ status: "complete_in_progress" }));
    expect(await execute()).toMatchObject({ kind: "uncertain" });
    expect(await route.inspect(context, hooks.committed[0]?.routeState ?? {})).toMatchObject({ kind: "none", conclusive: false });
    expect(fake.sent("complete")).toHaveLength(1);
  });

  it("does not poll at all once the checkout has expired", async () => {
    let clock = Date.now();
    await prepare({ clock: () => new Date(clock) });
    fake.session.expires_at = new Date(clock + 60_000).toISOString();
    fake.next("complete", (step) => {
      clock += 61_000;
      return drop(step);
    });
    expect(await execute()).toMatchObject({ kind: "uncertain" });
    expect(operations().slice(3)).toEqual(["complete"]);
  });

  it("stops polling when the checkout expires", async () => {
    fake.next("complete", () => fake.view({ status: "complete_in_progress", expires_at: "2020-01-01T00:00:00Z" }));
    expect(await execute()).toMatchObject({ kind: "uncertain" });
    expect(operations().slice(3)).toEqual(["complete"]);
  });
});

describe("the order", () => {
  it("is reported from the checkout when the order endpoint fails", async () => {
    for (const step of [drop, json({}, 500), json({ ...fake.order, id: "ord_other" }), json({ ...fake.order, status: "lost" })]) {
      fake.next("order", step);
      await prepareAgain();
      expect(await execute()).toEqual({ kind: "confirmed", order: placedOrder() });
      expect(context.notes.map(({ type }) => type)).toContain("ucp.order_lookup_failed");
      fake.placed.length = 0;
      fake.requests.length = 0;
    }
  });

  it("carries the total the merchant really charged, even when it is not the approved one", async () => {
    fake.next("order", json({ ...fake.order, totals: totals({ total: 9999 }) }));
    expect(await execute()).toMatchObject({ order: { total: 9999 } });
  });

  it("links to the merchant's home page instead of another origin", async () => {
    fake.next("order", json({ ...fake.order, permalink_url: "https://evil.example/ord_one" }));
    expect(await execute()).toMatchObject({ order: { permalinkUrl: `${fake.origin}/` } });
  });

  async function prepareAgain() {
    fake.session.status = "incomplete";
    delete fake.session.order;
    await prepare();
  }
});

describe("stopping", () => {
  /** What the same process finds when core looks up a submission that it recorded and then refused. */
  const expectNothingSent = async () => {
    const seen = await route.inspect(createContext(fake.merchant), hooks.committed[0]?.routeState ?? {});
    expect(seen).toMatchObject({ kind: "none", conclusive: true, failure: { code: "CHECKOUT_INTERRUPTED" } });
    expect(fake.sent("complete")).toHaveLength(0);
  };

  it("sends nothing when the caller aborts right after the commit, now or later", async () => {
    const controller = new AbortController();
    context = createContext(fake.merchant, { signal: controller.signal });
    hooks = createHooks(approved, fake.merchant, { commitSubmit: async () => controller.abort() });
    expect(await execute()).toEqual(failure("CHECKOUT_INTERRUPTED"));
    await expectNothingSent();
  });

  it("sends nothing, now or later, when the submission was recorded but then halted", async () => {
    const halt = new CheckoutHalt({ code: "CHECKOUT_INTERRUPTED", message: "Stopped" });
    hooks = createHooks(approved, fake.merchant, { commitSubmit: () => Promise.reject(halt) });
    await expect(execute()).rejects.toBe(halt);
    await expectNothingSent();
  });

  it("is uncertain when the caller aborts while Complete is running", async () => {
    const controller = new AbortController();
    context = createContext(fake.merchant, { signal: controller.signal });
    fake.next("complete", (step) => {
      controller.abort();
      return hang(step);
    });
    expect(await execute()).toMatchObject({ kind: "uncertain" });
    expect(operations().slice(3)).toEqual(["complete"]);
  });
});

describe("a second execute", () => {
  it("sends nothing for a state that already holds a submission", async () => {
    await execute();
    fake.requests.length = 0;
    routeState = hooks.committed[0]?.routeState ?? {};
    route = createFastRoute();
    expect(await execute()).toMatchObject({ kind: "uncertain" });
    expect(fake.requests).toHaveLength(0);
  });

  it("submits once when two run at the same time", async () => {
    const other = createHooks(approved, fake.merchant);
    const results = await Promise.all([execute(), route.execute(context, approved, routeState, other)]);
    expect(results.map(({ kind }) => kind).sort()).toEqual(["confirmed", "uncertain"]);
    expect(fake.sent("complete")).toHaveLength(1);
  });

  it.each([{}, { sessionId: "chk_one", endpoint: "https://evil.example/ucp" }, { sessionId: 4 }])("refuses the state %j", async (state) => {
    routeState = state;
    expect(await execute()).toEqual(failure("INTERNAL"));
    expect(fake.requests).toHaveLength(0);
  });
});

describe("a connection that was never made", () => {
  it("is tried again for the card, with the same request to the same address", async () => {
    const network = failingFetch(/^\/tokenize$/, 2);
    await prepare({ fetch: network.fetch });
    expect(await execute()).toEqual({ kind: "confirmed", order: placedOrder() });
    expect(network.tries()).toBe(3);
    expect(fake.sent("tokenize")).toHaveLength(1);
    expect(hooks.revealed()).toBe(1);
  });

  it("fails before payment when it keeps happening", async () => {
    const network = failingFetch(/^\/tokenize$/, Infinity);
    await prepare({ fetch: network.fetch });
    expect(await execute()).toEqual(failure("MERCHANT_ERROR"));
    expect(network.tries()).toBe(4);
    expect(hooks.committed).toHaveLength(0);
    expect(fake.sent("complete")).toHaveLength(0);
  });

  it("is not tried again when the card may have been sent", async () => {
    const reset = () => new TypeError("fetch failed", { cause: Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "read" }) });
    const network = failingFetch(/^\/tokenize$/, 1, reset);
    await prepare({ fetch: network.fetch });
    expect(await execute()).toEqual(failure("MERCHANT_ERROR"));
    expect(network.tries()).toBe(1);
  });

  it("repeats Complete only after Get Checkout has shown twice that it is unpaid", async () => {
    const network = failingFetch(/\/complete$/, 1);
    await prepare({ fetch: network.fetch });
    expect(await execute()).toEqual({ kind: "confirmed", order: placedOrder() });
    expect(network.tries()).toBe(2);
    expect(operations()).toEqual(["get", "tokenize", "get", "get", "get", "complete", "order"]);
    expect(context.notes.filter(({ type }) => type === "ucp.complete_replayed")).toHaveLength(1);
  });

  it("stops trying when the step is aborted", async () => {
    const stop = new AbortController();
    const network = failingFetch(/^\/tokenize$/, Infinity);
    await prepare({
      fetch: async (input, init) => {
        if (network.tries() === 1) stop.abort();
        return network.fetch(input, init);
      },
    });
    context = createContext(fake.merchant, { signal: stop.signal });
    expect(await execute()).toEqual(failure("CHECKOUT_INTERRUPTED"));
    expect(network.tries()).toBe(2);
  });
});
