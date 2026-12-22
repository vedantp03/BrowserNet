import { connect, type Socket } from "node:net";
import { MerchantSchema } from "@browsernet/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSandbox, type Sandbox } from "../src/index.ts";
import {
  BUYER,
  CARD,
  codesOf,
  CONTACT_FORM,
  DESTINATION,
  expectLedger,
  fullPrice,
  ledgerRow,
  newKey,
  PAY_FORM,
  totalOf,
  ucpClient,
  until,
  webClient,
  type UcpClient,
  type WebClient,
} from "./helpers.ts";

/** A valid number by the Luhn check, but not on the list. */
const OTHER_CARD = "5555555555554444";

let sandbox: Sandbox;
let ucp: UcpClient;
let web: WebClient;

beforeAll(async () => {
  sandbox = await startSandbox({ port: 0, paymentPort: 0, roguePort: 0, timeScale: 0.2 });
  ucp = ucpClient(sandbox);
  web = webClient(sandbox);
});
afterAll(() => sandbox.close());

/** Sends bytes and returns everything the server sent before the connection ended. */
function rawExchange(origin: string, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(Number(new URL(origin).port), "127.0.0.1", () => socket.write(request));
    let received = "";
    socket.on("data", (chunk) => (received += chunk.toString()));
    socket.on("error", (error: NodeJS.ErrnoException) => (error.code === "ECONNRESET" ? resolve(received) : reject(error)));
    socket.on("close", () => resolve(received));
  });
}

describe("startSandbox", () => {
  it("returns the documented merchant with its real origins", () => {
    expect(MerchantSchema.parse(sandbox.merchant)).toEqual({
      id: "sandbox-store",
      name: "Sandbox Store",
      origin: sandbox.origin,
      paymentOrigins: [sandbox.paymentOrigin, sandbox.origin],
      routes: ["ucp", "browser"],
      browserProfile: "sandbox-store",
      currency: "USD",
      mode: "test",
      payer: "browsernet",
    });
    expect(new Set([sandbox.origin, sandbox.paymentOrigin, sandbox.rogueOrigin]).size).toBe(3);
  });

  it("advertises UCP on its own origin", async () => {
    const response = await fetch(`${sandbox.origin}/.well-known/ucp`);
    expect(await response.json()).toMatchObject({
      ucp: {
        version: "2026-08-25",
        services: { "dev.ucp.shopping": [{ transport: "rest", endpoint: `${sandbox.origin}/ucp` }] },
        capabilities: { "dev.ucp.shopping.checkout": [{ version: "2026-08-25" }] },
        payment_handlers: {},
      },
    });
  });

  it("serves the ledger and forgets everything on reset", async () => {
    const other = await startSandbox({ port: 0, paymentPort: 0, roguePort: 0 });
    try {
      const client = ucpClient(other);
      const key = newKey();
      const body = { line_items: [{ item: { id: "BN-OK" }, quantity: 1 }] };
      const first = await client.checkout(client.call("POST", "/checkout-sessions", { key, body }), 201);
      expect(await (await fetch(`${other.origin}/__sandbox/ledger`)).json()).toEqual(other.ledger());
      expect(other.ledger()).toHaveLength(1);
      expect((await fetch(`${other.origin}/__sandbox/reset`, { method: "POST" })).status).toBe(204);
      expect(other.ledger()).toEqual([]);
      const second = await client.checkout(client.call("POST", "/checkout-sessions", { key, body }), 201);
      expect(second.id).not.toBe(first.id);
    } finally {
      await other.close();
    }
  });

  it("closes at once with open sockets and a slow submit in flight, and frees its ports", async () => {
    const other = await startSandbox({ port: 0, paymentPort: 0, roguePort: 0, timeScale: 10 });
    const client = ucpClient(other);
    const quiet = webClient(other);
    const sockets: Socket[] = [];
    for (const origin of [other.origin, other.paymentOrigin, other.rogueOrigin]) {
      const socket = connect(Number(new URL(origin).port), "127.0.0.1");
      socket.on("error", () => undefined);
      await new Promise((resolve) => socket.once("connect", resolve));
      sockets.push(socket);
    }
    const slow = client.create("BN-SLOW").then(
      () => "answered",
      () => "dropped",
    );
    const { path } = await quiet.quote("BN-NO-CONFIRM");
    await quiet.pay(path);

    const ended = Promise.all(sockets.map((socket) => new Promise((resolve) => socket.once("close", resolve))));
    const start = performance.now();
    await Promise.all([other.close(), other.close()]);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(await slow).toBe("dropped");
    await ended;

    const again = await startSandbox({
      port: Number(new URL(other.origin).port),
      paymentPort: Number(new URL(other.paymentOrigin).port),
      roguePort: Number(new URL(other.rogueOrigin).port),
    });
    expect(again.origin).toBe(other.origin);
    await again.close();
  });

  it("cleans up when one of its ports is taken", async () => {
    await expect(startSandbox({ port: 0, paymentPort: 0, roguePort: Number(new URL(sandbox.origin).port) })).rejects.toThrow("EADDRINUSE");
  });
});

describe("dropped connections", () => {
  it("sends no byte over UCP, after placing the order", async () => {
    const ready = await ucp.quote("BN-LOST-RESPONSE");
    const body = JSON.stringify(ucp.payment(await ucp.token(ready)));
    const received = await rawExchange(
      sandbox.origin,
      `POST /ucp/checkout-sessions/${ready.id}/complete HTTP/1.1\r\nHost: localhost\r\nUCP-Agent: profile="https://a.example/p"\r\nIdempotency-Key: ${newKey()}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
    );
    expect(received).toBe("");
    expect(ledgerRow(sandbox, ready.id)).toMatchObject({ submits: 1, distinctSubmits: 1, orders: [{ charged: fullPrice("BN-LOST-RESPONSE") }] });
  });

  it("sends no byte to the browser, before processing anything", async () => {
    const { id, path } = await web.quote("BN-CRASH-NO-ORDER");
    const body = new URLSearchParams(PAY_FORM).toString();
    const received = await rawExchange(
      sandbox.origin,
      `POST ${path}/pay HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
    );
    expect(received).toBe("");
    expect(ledgerRow(sandbox, id)).toMatchObject({ submits: 1, distinctSubmits: 1, orders: [] });
  });
});

describe("UCP idempotency", () => {
  it("replays create, update and complete, and refuses a changed body or another operation", async () => {
    const key = newKey();
    const body = { line_items: [{ item: { id: "BN-OK" }, quantity: 1 }] };
    const first = await ucp.call("POST", "/checkout-sessions", { key, body });
    expect(await ucp.call("POST", "/checkout-sessions", { key, body: { line_items: [{ quantity: 1, item: { id: "BN-OK" } }] } })).toEqual(first);
    expect(await ucp.call("POST", "/checkout-sessions", { key, body: { line_items: [{ item: { id: "BN-OK" }, quantity: 2 }] } })).toMatchObject({
      status: 409,
      body: { code: "idempotency_conflict" },
    });
    const { id } = await ucp.create("BN-OK");
    expect((await ucp.call("PUT", `/checkout-sessions/${id}`, { key, body })).status).toBe(409);
  });

  it("places one order for repeated, conflicting and later completions", async () => {
    const ready = await ucp.quote("BN-OK");
    const token = await ucp.token(ready);
    const key = newKey();
    const first = await ucp.complete(ready.id, token, key);
    expect(await ucp.complete(ready.id, token, key)).toEqual(first);
    expectLedger(sandbox, ready.id, { submits: 2, distinct: 1, orders: 1, net: fullPrice("BN-OK") });

    expect((await ucp.complete(ready.id, await ucp.token(ready), key)).status).toBe(409);
    expectLedger(sandbox, ready.id, { submits: 3, distinct: 1, orders: 1, net: fullPrice("BN-OK") });

    const later = await ucp.checkout(ucp.complete(ready.id, await ucp.token(ready)));
    expect(later.order).toEqual((await ucp.get(ready.id)).order);
    expectLedger(sandbox, ready.id, { submits: 4, distinct: 2, orders: 1, net: fullPrice("BN-OK") });
  });

  it("gives simultaneous completions one order, whether they share a key or not", async () => {
    const ready = await ucp.quote("BN-SLOW");
    const [token, otherToken] = [await ucp.token(ready), await ucp.token(ready)];
    const key = newKey();
    const same = [ucp.complete(ready.id, token, key), ucp.complete(ready.id, token, key), ucp.complete(ready.id, token, key)];
    await until(() => ledgerRow(sandbox, ready.id).submits, (submits) => submits === 3);
    const other = await ucp.checkout(ucp.complete(ready.id, otherToken));
    expect(other.status).toBe("complete_in_progress");
    const answers = await Promise.all(same);
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(answers[0]?.body).toMatchObject({ status: "completed" });
    expectLedger(sandbox, ready.id, { submits: 4, distinct: 2, orders: 1, net: fullPrice("BN-SLOW") });
  });

  it("recovers from simultaneous replays after a crash with one order", async () => {
    const ready = await ucp.quote("BN-CRASH-NO-ORDER");
    const token = await ucp.token(ready);
    const key = newKey();
    const results = await Promise.allSettled([1, 2, 3].map(() => ucp.complete(ready.id, token, key)));
    expect(results.filter(({ status }) => status === "rejected")).toHaveLength(1);
    expectLedger(sandbox, ready.id, { submits: 3, distinct: 1, orders: 1, net: fullPrice("BN-CRASH-NO-ORDER") });
  });

  it("requires its headers, and still counts a submission without them", async () => {
    const { id } = await ucp.quote("BN-OK");
    const path = `/checkout-sessions/${id}/complete`;
    expect(await ucp.call("POST", path, { key: null, body: {} })).toMatchObject({ status: 400, body: { code: "idempotency_key_required" } });
    expect(await ucp.call("POST", path, { body: {}, headers: { "ucp-agent": "" } })).toMatchObject({ status: 400, body: { code: "ucp_agent_required" } });
    expect(await ucp.call("GET", `/checkout-sessions/${id}`, { headers: { "ucp-agent": "BrowserNet" } })).toMatchObject({ status: 400 });
    expectLedger(sandbox, id, { submits: 2, orders: 0 });
  });
});

describe("UCP checkout", () => {
  it("replaces the whole checkout on update", async () => {
    const ready = await ucp.update((await ucp.create("BN-OK")).id, "BN-OK", "express", 3);
    expect(totalOf(ready)).toBe(12600 + 1008 + 1400);
    const emptied = await ucp.checkout(ucp.call("PUT", `/checkout-sessions/${ready.id}`, { body: { line_items: [{ item: { id: "BN-OK" }, quantity: 1 }] } }));
    expect(emptied.status).toBe("incomplete");
    expect(emptied).not.toHaveProperty("buyer");
    expect(emptied).not.toHaveProperty("fulfillment");
  });

  it("counts every payable create and update response as one view, and each Get Checkout as another", async () => {
    const { id } = await ucp.checkout(ucp.call("POST", "/checkout-sessions", { body: ucp.input("BN-PRICE-BUMP") }), 201);
    for (let i = 0; i < 3; i++) expect(totalOf(await ucp.update(id, "BN-PRICE-BUMP"))).toBe(fullPrice("BN-PRICE-BUMP"));
    const bumped = totalOf(await ucp.get(id));
    expect(bumped).toBeGreaterThan(fullPrice("BN-PRICE-BUMP"));
    expect(totalOf(await ucp.update(id, "BN-PRICE-BUMP"))).toBe(bumped);
  });

  it("can create a payable checkout in one request", async () => {
    const ready = await ucp.checkout(ucp.call("POST", "/checkout-sessions", { body: ucp.input("BN-OK") }), 201);
    expect(ready.status).toBe("ready_for_complete");
    expect(totalOf(ready)).toBe(fullPrice("BN-OK"));
  });

  it.each([
    [{ buyer: { ...BUYER, email: "not an email" } }, "invalid", "$.buyer.email"],
    [{ buyer: { ...BUYER, last_name: "" } }, "missing", "$.buyer.last_name"],
    [{ buyer: { ...BUYER, phone_number: "call me" } }, "invalid", "$.buyer.phone_number"],
    [{ destination: { ...DESTINATION, postal_code: "ABCDE" } }, "invalid", "$.fulfillment.methods[0].destinations[0].postal_code"],
    [{ destination: { ...DESTINATION, address_country: "AQ" } }, "address_undeliverable", "$.fulfillment.methods[0].destinations[0].address_country"],
  ])("names the bad field in %j", async ({ buyer = BUYER, destination = DESTINATION }: { buyer?: object; destination?: object }, code, path) => {
    const { id } = await ucp.create("BN-OK");
    const body = { line_items: [{ item: { id: "BN-OK" }, quantity: 1 }], buyer, fulfillment: { methods: [{ type: "shipping", destinations: [destination] }] } };
    const checkout = await ucp.checkout(ucp.call("PUT", `/checkout-sessions/${id}`, { body }));
    expect(checkout.status).toBe("incomplete");
    expect(checkout.messages).toEqual([expect.objectContaining({ code, path, severity: "recoverable" })]);
  });

  it.each([
    ["no lines", { line_items: [] }],
    ["no quantity", { line_items: [{ item: { id: "BN-OK" } }] }],
    ["too many", { line_items: [{ item: { id: "BN-OK" }, quantity: 21 }] }],
    ["a fraction", { line_items: [{ item: { id: "BN-OK" }, quantity: 1.5 }] }],
    ["not an object", ["BN-OK"]],
  ])("refuses a body with %s", async (_name, body) => {
    expect(await ucp.call("POST", "/checkout-sessions", { body })).toMatchObject({ status: 400, body: { code: "invalid_request" } });
  });

  it("answers for unknown items, sessions and orders", async () => {
    expect(await ucp.call("POST", "/checkout-sessions", { body: ucp.input("NOPE") })).toMatchObject({
      status: 200,
      body: { ucp: { status: "error" }, messages: [{ code: "item_unavailable", severity: "unrecoverable" }] },
    });
    for (const [method, path] of [["GET", "/checkout-sessions/chk_x"], ["POST", "/checkout-sessions/chk_x/complete"], ["GET", "/orders/ord_x"]] as const) {
      expect(await ucp.call(method, path, method === "POST" ? { body: {} } : {})).toMatchObject({ status: 404, body: { code: "not_found" } });
    }
  });

  it("cancels an open checkout for good, and refuses to cancel a finished one", async () => {
    const open = await ucp.quote("BN-OK");
    const canceled = await ucp.checkout(ucp.call("POST", `/checkout-sessions/${open.id}/cancel`, { body: {} }));
    expect(canceled.status).toBe("canceled");
    expect(canceled.continue_url).toBeUndefined();
    expect((await ucp.checkout(ucp.complete(open.id, await ucp.token(open)))).status).toBe("canceled");
    expectLedger(sandbox, open.id, { submits: 1, orders: 0 });

    const paid = await ucp.quote("BN-OK");
    await ucp.complete(paid.id, await ucp.token(paid));
    const refused = await ucp.checkout(ucp.call("POST", `/checkout-sessions/${paid.id}/cancel`, { body: {} }));
    expect(refused.status).toBe("completed");
    expect(codesOf(refused)).toEqual(["cancel_not_allowed"]);
    expect(codesOf(await ucp.update(paid.id, "BN-OK", "express"))).toEqual(["update_not_allowed"]);
    expect(totalOf(await ucp.get(paid.id))).toBe(fullPrice("BN-OK"));
  });
});

describe("cards and tokens", () => {
  it("binds a token to its checkout and uses it once", async () => {
    const [mine, theirs] = [await ucp.quote("BN-OK"), await ucp.quote("BN-IFRAME")];
    const token = await ucp.token(mine);
    const stolen = await ucp.checkout(ucp.complete(theirs.id, token));
    expect(stolen.status).toBe("incomplete");
    expect(codesOf(stolen)).toEqual(["payment_failed"]);
    expectLedger(sandbox, theirs.id, { submits: 1, orders: 0 });
    expect((await ucp.checkout(ucp.complete(mine.id, token))).status).toBe("completed");

    const declined = await ucp.quote("BN-DECLINE");
    const spent = await ucp.token(declined);
    await ucp.complete(declined.id, spent);
    await ucp.update(declined.id, "BN-DECLINE");
    expect(codesOf(await ucp.checkout(ucp.complete(declined.id, spent)))).toEqual(["payment_failed"]);
  });

  it("does not take a UCP token of another session on the web page", async () => {
    const token = await ucp.token(await ucp.quote("BN-IFRAME"));
    const { id, path } = await web.quote("BN-IFRAME");
    await web.submit(`${path}/pay`, { payment_token: token });
    const page = await web.page(path);
    expect(page.step).toBe("payment");
    expect(page.html).toContain("enter your card details again");
    expectLedger(sandbox, id, { submits: 1, orders: 0 });
  });

  it("refuses every other card number and repeats it nowhere", async () => {
    const ready = await ucp.quote("BN-OK");
    const refused = await ucp.tokenize(ready, { number: OTHER_CARD });
    expect(refused).toMatchObject({ status: 400, body: { code: "card_not_accepted" } });
    const { path, id } = await web.quote("BN-OK");
    await web.pay(path, { ...PAY_FORM, card_number: OTHER_CARD });
    const page = await web.page(path);
    expect(page.step).toBe("payment");
    expect(page.html).toContain("only accepts test cards");
    expectLedger(sandbox, id, { submits: 1, orders: 0 });

    const malformed = await fetch(`${sandbox.paymentOrigin}/tokenize`, { method: "POST", headers: { "content-type": "application/json" }, body: `{"number":"${OTHER_CARD}` });
    expect(malformed.status).toBe(400);
    const wrongType = await ucp.tokenize(ready, { number: Number(OTHER_CARD) });
    expect(wrongType).toMatchObject({ status: 400, body: { code: "invalid_request" } });
    for (const text of [JSON.stringify(refused), page.html, await malformed.text(), JSON.stringify(wrongType), JSON.stringify(sandbox.ledger())]) {
      expect(text).not.toContain(OTHER_CARD);
    }
  });

  it("shows only the last four digits of an accepted card", async () => {
    const ready = await ucp.quote("BN-OK");
    const done = JSON.stringify(await ucp.complete(ready.id, await ucp.token(ready)));
    expect(done).toContain('"last_digits":"1984"');
    expect(done).not.toContain(CARD.number);
    expect(done).not.toContain("tok_");
  });

  it.each([
    [{ exp_month: 13 }, "MM / YY"],
    [{ exp_year: 2020 }, "expired"],
    [{ cvc: "12" }, "security code"],
    [{ name: " " }, "name"],
    [{ postal_code: "" }, "ZIP"],
  ])("refuses to tokenize with %j", async (change, message) => {
    const answer = await ucp.tokenize(await ucp.create("BN-OK"), change);
    expect(answer).toMatchObject({ status: 400, body: { code: "card_not_accepted", content: expect.stringContaining(message) } });
  });

  it("does not tokenize for an unknown checkout", async () => {
    const ready = await ucp.create("BN-OK");
    expect(await ucp.tokenize({ ...ready, id: "chk_unknown" })).toMatchObject({ status: 404, body: { code: "not_found" } });
  });
});

describe("web forms", () => {
  it("shows an inline error for each bad contact field and keeps what was typed", async () => {
    const path = await web.addToCart("BN-OK");
    await web.submit(`${path}/contact`, { ...CONTACT_FORM, email: "nope", last_name: "", postal_code: "1", first_name: '<script>alert("x")</script>' });
    const page = await web.page(path);
    expect(page.step).toBe("contact");
    expect(page.html.match(/aria-invalid="true"/g)).toHaveLength(3);
    for (const message of ["Enter a valid email address", "Last name is required", "Enter a valid ZIP code"]) expect(page.html).toContain(message);
    expect(page.html).toContain('value="nope"');
    expect(page.html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(page.html).not.toContain('<script>alert("x")');
    await web.submit(`${path}/contact`, CONTACT_FORM);
    expect((await web.page(path)).html).not.toContain('aria-invalid="true"');
  });

  it("shows an inline error for each bad card field and never the number", async () => {
    const { id, path } = await web.quote("BN-OK");
    await web.pay(path, { ...PAY_FORM, card_exp: "1/2", card_cvc: "", card_name: "", card_zip: "" });
    const page = await web.page(path);
    expect(page.step).toBe("payment");
    expect(page.html.match(/aria-invalid="true"/g)).toHaveLength(4);
    expect(page.html).not.toContain(CARD.number);
    expectLedger(sandbox, id, { submits: 1, orders: 0 });
  });

  it("does not let a buyer skip a step", async () => {
    const path = await web.addToCart("BN-OK");
    await web.submit(`${path}/shipping`, { delivery: "standard" });
    expect((await web.page(path)).step).toBe("contact");
    await web.pay(path);
    expect((await web.page(path)).step).toBe("contact");
    expectLedger(sandbox, path.replace("/checkout/", ""), { submits: 1, orders: 0 });
  });

  it.each(["0", "21", "-1", "1.5", "two", ""])("refuses quantity %j", async (quantity) => {
    const response = await web.post("/cart", { sku: "BN-OK", quantity });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Choose a quantity from 1 to 20");
  });

  it("answers 404 for unknown products, checkouts and orders", async () => {
    for (const path of ["/products/NOPE", "/checkout/chk_nope", "/orders/ord_nope", "/nope"]) expect((await web.page(path)).status).toBe(404);
    expect((await web.post("/cart", { sku: "NOPE", quantity: "1" })).status).toBe(404);
  });

  it("creates one order when /pay is posted twice, and counts two submits", async () => {
    const { id, path } = await web.quote("BN-OK");
    const answers = await Promise.all([web.pay(path), web.pay(path)]);
    expect(answers.map(({ status }) => status)).toEqual([303, 303]);
    await web.pay(path);
    expect((await web.page(path)).step).toBe("confirmed");
    expectLedger(sandbox, id, { submits: 3, distinct: 3, orders: 1, net: fullPrice("BN-OK") });
  });

  it("changes nothing on GET except the count of payable views", async () => {
    const path = await web.addToCart("BN-PRICE-BUMP");
    for (let i = 0; i < 3; i++) await web.page(path);
    await web.submit(`${path}/contact`, CONTACT_FORM);
    for (let i = 0; i < 3; i++) await web.page(path);
    await web.submit(`${path}/shipping`, { delivery: "standard" });
    expect((await web.page(path)).html).toContain("$52.00");
    expect((await web.page(path)).html).toContain("$59.00");
  });
});

describe("concurrent sessions", () => {
  it("keeps sessions apart, by SKU and within one SKU", async () => {
    const skus = ["BN-OK", "BN-PRICE-BUMP", "BN-PRICE-BUMP", "BN-DECLINE", "BN-LOST-RESPONSE", "BN-CRASH-NO-ORDER", "BN-3DS", "BN-SLOW", "BN-SLOW"] as const;
    const outcomes = await Promise.all(
      skus.map(async (sku) => {
        const ready = await ucp.quote(sku);
        expect(totalOf(ready)).toBe(fullPrice(sku));
        await ucp.complete(ready.id, await ucp.token(ready)).catch(() => undefined);
        const row = ledgerRow(sandbox, ready.id);
        return [row.sku, row.submits, row.orders.length];
      }),
    );
    expect(outcomes).toEqual(skus.map((sku) => [sku, 1, ["BN-DECLINE", "BN-CRASH-NO-ORDER", "BN-3DS"].includes(sku) ? 0 : 1]));
    expect(new Set(sandbox.ledger().map((row) => row.sessionId)).size).toBe(sandbox.ledger().length);
  });
});
