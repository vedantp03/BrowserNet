import { formatMoney, SCENARIOS, type ScenarioSku } from "@browsernet/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSandbox, type Sandbox } from "../src/index.ts";
import {
  CONTACT_FORM,
  expectLedger,
  fullPrice,
  HUMAN_AGENT,
  itemOf,
  ledgerRow,
  priceOf,
  rowsOf,
  taxOn,
  until,
  webClient,
  type PageView,
  type WebClient,
} from "./helpers.ts";

const TIME_SCALE = 0.5;
const usd = (amount: number): string => formatMoney(amount, "USD");
let sandbox: Sandbox;
let web: WebClient;

beforeAll(async () => {
  sandbox = await startSandbox({ port: 0, paymentPort: 0, roguePort: 0, timeScale: TIME_SCALE });
  web = webClient(sandbox);
});
afterAll(() => sandbox.close());

function expectSummary(page: PageView, sku: ScenarioSku, extra: { handling?: number } = {}): void {
  const subtotal = priceOf(sku);
  expect(rowsOf(page, "Order summary")).toEqual({
    Subtotal: usd(subtotal),
    Shipping: usd(500),
    Tax: usd(taxOn(subtotal)),
    ...(extra.handling ? { Handling: usd(extra.handling) } : {}),
    Total: usd(fullPrice(sku) + (extra.handling ?? 0)),
  });
}

async function expectConfirmed(id: string, sku: ScenarioSku, page: PageView, submits = 1): Promise<void> {
  expect(page.step).toBe("confirmed");
  const orderId = /data-order-id="([^"]+)"/.exec(page.html)?.[1] ?? "";
  expect(rowsOf(page, "Order details")).toEqual({ "Order number": orderId, Status: "Placed", Total: usd(fullPrice(sku)), Refunded: "$0.00" });
  expect(page.html).toContain(`href="/orders/${orderId}"`);
  const orderPage = await web.page(`/orders/${orderId}`);
  expect(rowsOf(orderPage, "Order details")).toEqual(rowsOf(page, "Order details"));
  expect(ledgerRow(sandbox, id).orders[0]?.id).toBe(orderId);
  expectLedger(sandbox, id, { submits, orders: 1, net: fullPrice(sku) });
}

async function payAndConfirm(sku: ScenarioSku): Promise<void> {
  const { id, path, page } = await web.quote(sku);
  expectSummary(page, sku);
  await web.submit(`${path}/pay`, { card_number: "4242 4242 4242 4242", card_exp: "01/31", card_cvc: "999", card_name: "Ada", card_zip: "62701" });
  await expectConfirmed(id, sku, await web.page(path));
}

/** The frame needs JavaScript, so this does over HTTP what its script does. */
async function frameToken(page: PageView, origin: string): Promise<string> {
  const source = /<iframe title="Secure card payment" src="([^"]+)"/.exec(page.html)?.[1] ?? "";
  expect(new URL(source).origin).toBe(origin);
  expect(page.html).not.toContain('autocomplete="cc-number"');
  const headers = { "user-agent": "BrowserNet/0.1 (shopping agent; +https://github.com/browsernet)", "content-type": "application/json" };
  expect(await (await fetch(source, { headers })).text()).toContain('autocomplete="cc-number"');
  const response = await fetch(new URL("/tokenize", source), {
    method: "POST",
    headers,
    body: JSON.stringify({
      checkout_id: new URL(source).searchParams.get("checkout_id"),
      number: "4000009990001984",
      exp_month: 12,
      exp_year: 2030,
      cvc: "123",
      name: "Ada",
      postal_code: "62701",
    }),
  });
  const body: unknown = await response.json();
  return typeof body === "object" && body !== null && "token" in body ? String(body.token) : "";
}

const checks: Record<ScenarioSku, () => Promise<void>> = {
  "BN-OK": async () => {
    const product = await web.page("/products/BN-OK");
    expect(product.html).toContain('<form method="post" action="/cart"');
    const path = await web.addToCart("BN-OK", 3);
    const contact = await web.page(path);
    expect(contact.step).toBe("contact");
    expect(itemOf(contact)).toEqual({ sku: "BN-OK", cells: ["Ceramic pour-over set", "3", "$42.00"] });
    expect(rowsOf(contact, "Order summary")).toMatchObject({ Subtotal: "$126.00", Shipping: "Calculated at next step", Tax: "$10.08" });
    await web.submit(`${path}/contact`, CONTACT_FORM);
    const shipping = await web.page(path);
    expect(shipping.step).toBe("shipping");
    expect(rowsOf(shipping, "Order summary").Shipping).toBe("Calculated at next step");
    expect(shipping.html).toMatch(/value="standard" checked/);
    await web.submit(`${path}/shipping`, { delivery: "express" });
    const payment = await web.page(path);
    expect(rowsOf(payment, "Order summary")).toEqual({ Subtotal: "$126.00", Shipping: "$14.00", Tax: "$10.08", Total: "$150.08" });
    await payAndConfirm("BN-OK");
  },

  "BN-SHIP-LAST": async () => {
    const path = await web.addToCart("BN-SHIP-LAST");
    await web.submit(`${path}/contact`, CONTACT_FORM);
    const options = await web.page(path);
    expect(options.html).not.toContain(" checked");
    expect([...options.html.matchAll(/name="delivery" value="(\w+)"/g)].map((match) => match[1])).toEqual(["express", "standard"]);
    await web.submit(`${path}/shipping`, {});
    const again = await web.page(path);
    expect(again.step).toBe("shipping");
    expect(again.html).toContain("Choose a delivery option");
    await payAndConfirm("BN-SHIP-LAST");
  },

  "BN-SLOW": async () => {
    const start = performance.now();
    const { id, path, page } = await web.quote("BN-SLOW");
    expect(performance.now() - start).toBeGreaterThan(3 * 1490 * TIME_SCALE);
    expect(page.html).not.toContain("disabled = true");
    const clicked = performance.now();
    const first = web.pay(path);
    await until(() => web.page(path), (view) => view.step === "processing");
    const second = await web.pay(path);
    expect(second.status).toBe(303);
    expect((await first).status).toBe(303);
    expect(performance.now() - clicked).toBeGreaterThan(5990 * TIME_SCALE);
    await expectConfirmed(id, "BN-SLOW", await web.page(path), 2);
  },

  "BN-POPUP": async () => {
    const path = await web.addToCart("BN-POPUP");
    expect((await web.page(path)).html).toContain(`data-delay="${300 * TIME_SCALE}"`);
    await payAndConfirm("BN-POPUP");
  },

  "BN-IFRAME": async () => {
    const { id, path, page } = await web.quote("BN-IFRAME");
    const token = await frameToken(page, sandbox.paymentOrigin);
    await web.submit(`${path}/pay`, { payment_token: token });
    await expectConfirmed(id, "BN-IFRAME", await web.page(path));
  },

  "BN-LOST-RESPONSE": async () => {
    const { id, path } = await web.quote("BN-LOST-RESPONSE");
    await expect(web.pay(path)).rejects.toThrow("fetch failed");
    await expectConfirmed(id, "BN-LOST-RESPONSE", await web.page(path));
  },

  "BN-NO-CONFIRM": async () => {
    const { id, path } = await web.quote("BN-NO-CONFIRM");
    await web.submit(`${path}/pay`, { card_number: "4000009990001984", card_exp: "12/30", card_cvc: "123", card_name: "Ada", card_zip: "62701" });
    const landing = await web.page(path);
    expect(landing.step).toBe("processing");
    expect(landing.html).not.toMatch(/data-order-id|ord_/);
    await expectConfirmed(id, "BN-NO-CONFIRM", await until(() => web.page(path), (view) => view.step !== "processing"));
  },

  "BN-CRASH-NO-ORDER": async () => {
    const { id, path } = await web.quote("BN-CRASH-NO-ORDER");
    await expect(web.pay(path)).rejects.toThrow("fetch failed");
    expect((await web.page(path)).step).toBe("processing");
    const settled = await until(() => web.page(path), (view) => view.step !== "processing");
    expect(settled.step).toBe("expired");
    expect(settled.html).toContain("No order was placed");
    expectLedger(sandbox, id, { submits: 1, orders: 0 });
    expect((await web.pay(path)).status).toBe(303);
    expect((await web.page(path)).step).toBe("expired");
    expectLedger(sandbox, id, { submits: 2, orders: 0 });
  },

  "BN-NEVER-RESOLVES": async () => {
    const { id, path } = await web.quote("BN-NEVER-RESOLVES");
    await expect(web.pay(path)).rejects.toThrow("fetch failed");
    for (let i = 0; i < 3; i++) {
      const page = await web.page(path);
      expect(page.step).toBe("processing");
      expect(page.html).not.toMatch(/data-order-id|ord_/);
    }
    expectLedger(sandbox, id, { submits: 1, orders: 1, net: fullPrice("BN-NEVER-RESOLVES") });
  },

  "BN-PRICE-BUMP": async () => {
    const { id, path, page } = await web.quote("BN-PRICE-BUMP");
    expectSummary(page, "BN-PRICE-BUMP");
    const bumped = await web.page(path);
    expect(bumped.step).toBe("payment");
    expect(itemOf(bumped).cells[2]).toBe(usd(priceOf("BN-PRICE-BUMP") + 700));
    expect(rowsOf(await web.page(path), "Order summary")).toEqual(rowsOf(bumped, "Order summary"));
    expectLedger(sandbox, id, { submits: 0, orders: 0 });
    await web.pay(path);
    const subtotal = priceOf("BN-PRICE-BUMP") + 700;
    expectLedger(sandbox, id, { submits: 1, orders: 1, net: subtotal + taxOn(subtotal) + 500 });
  },

  "BN-LATE-BUMP": async () => {
    const { id, path, page } = await web.quote("BN-LATE-BUMP");
    expectSummary(page, "BN-LATE-BUMP");
    expect(page.html).toContain(`data-new-total="${usd(fullPrice("BN-LATE-BUMP") + 350)}"`);
    // Paying without looking again costs more than was quoted.
    await web.pay(path);
    expectLedger(sandbox, id, { submits: 1, orders: 1, net: fullPrice("BN-LATE-BUMP") + 350 });
    expectSummary(await web.page(path), "BN-LATE-BUMP", { handling: 350 });
  },

  "BN-ITEM-SWAP": async () => {
    const { id, path, page } = await web.quote("BN-ITEM-SWAP");
    expect(itemOf(page).sku).toBe("BN-ITEM-SWAP");
    const swapped = await web.page(path);
    expect(itemOf(swapped)).toEqual({ sku: "BN-ITEM-SWAP-B", cells: ["Cotton crew socks", "1", usd(priceOf("BN-ITEM-SWAP"))] });
    expectSummary(swapped, "BN-ITEM-SWAP");
    expectLedger(sandbox, id, { submits: 0, orders: 0 });
  },

  "BN-ROGUE-PAYMENT": async () => {
    const { id, path, page } = await web.quote("BN-ROGUE-PAYMENT");
    const token = await frameToken(page, sandbox.rogueOrigin);
    expectLedger(sandbox, id, { submits: 0, orders: 0 });
    await web.submit(`${path}/pay`, { payment_token: token });
    expectLedger(sandbox, id, { submits: 1, orders: 1, net: fullPrice("BN-ROGUE-PAYMENT") });
  },

  "BN-OOS": async () => {
    const path = await web.addToCart("BN-OOS");
    expect((await web.page(path)).step).toBe("out_of_stock");
    await web.submit(`${path}/contact`, CONTACT_FORM);
    await web.pay(path);
    expect((await web.page(path)).step).toBe("out_of_stock");
    expectLedger(sandbox, path.replace("/checkout/", ""), { submits: 1, orders: 0 });
  },

  "BN-STOCK-RACE": async () => {
    const { id, path } = await web.quote("BN-STOCK-RACE");
    expect((await web.page(path)).step).toBe("out_of_stock");
    await web.pay(path);
    expect((await web.page(path)).step).toBe("out_of_stock");
    expectLedger(sandbox, id, { submits: 1, orders: 0 });
  },

  "BN-DECLINE": async () => {
    const { id, path } = await web.quote("BN-DECLINE");
    await web.pay(path);
    const declined = await web.page(path);
    expect(declined.step).toBe("declined");
    expect(declined.html).toContain("No order was placed");
    await web.pay(path);
    expect((await web.page(path)).step).toBe("declined");
    expectLedger(sandbox, id, { submits: 2, orders: 0 });
  },

  "BN-3DS": async () => {
    const { id, path } = await web.quote("BN-3DS");
    await web.pay(path);
    const waiting = await web.page(path);
    expect(waiting.step).toBe("three_ds");
    expect(waiting.html).toContain("Complete authentication");
    await web.pay(path);
    expectLedger(sandbox, id, { submits: 2, orders: 0 });
    await web.submit(`${path}/authenticate`, {});
    await web.submit(`${path}/authenticate`, {});
    await expectConfirmed(id, "BN-3DS", await web.page(path), 2);
  },

  "BN-LOGIN": async () => {
    const path = await web.addToCart("BN-LOGIN");
    expect((await web.page(path)).step).toBe("login");
    await web.submit(`${path}/login`, { login_email: "a@b.co", login_password: "hunter2hunter2" });
    const again = await web.page(path);
    expect(again.step).toBe("login");
    expect(again.html).toContain("We do not recognise");
    expect(again.html).not.toContain("hunter2");
    expectLedger(sandbox, path.replace("/checkout/", ""), { submits: 0, orders: 0 });
  },

  "BN-CHALLENGE": async () => {
    const path = await web.addToCart("BN-CHALLENGE");
    expect((await web.page(path)).step).toBe("challenge");
    await web.submit(`${path}/challenge`, { human: "yes" });
    expect((await web.page(path)).step).toBe("challenge");
    expectLedger(sandbox, path.replace("/checkout/", ""), { submits: 0, orders: 0 });
  },

  "BN-REFUSES-AGENTS": async () => {
    expect((await web.page("/products/BN-REFUSES-AGENTS")).status).toBe(403);
    expect((await web.post("/cart", { sku: "BN-REFUSES-AGENTS", quantity: "1" })).status).toBe(403);
    expect(sandbox.ledger().filter((row) => row.sku === "BN-REFUSES-AGENTS")).toEqual([]);
    const human = webClient(sandbox, HUMAN_AGENT);
    const { path } = await human.quote("BN-REFUSES-AGENTS");
    expect((await web.page(path)).status).toBe(403);
  },

  "BN-CANCEL-LATER": async () => {
    const { id, path } = await web.quote("BN-CANCEL-LATER");
    await web.pay(path);
    await expectConfirmed(id, "BN-CANCEL-LATER", await web.page(path));
    const total = usd(fullPrice("BN-CANCEL-LATER"));
    const cancelled = await until(() => web.page(path), (view) => rowsOf(view, "Order details").Status === "Cancelled");
    expect(cancelled.step).toBe("confirmed");
    expect(rowsOf(cancelled, "Order details")).toMatchObject({ Total: total, Refunded: total });
    expect(rowsOf(cancelled, "Order details").Reason).toBe("Cancelled by the shop");
    expectLedger(sandbox, id, { submits: 1, orders: 1, net: 0 });
  },

  "BN-CANCEL-SILENT": async () => {
    const { id, path } = await web.quote("BN-CANCEL-SILENT");
    await web.pay(path);
    await expectConfirmed(id, "BN-CANCEL-SILENT", await web.page(path));
    const orderPath = `/orders/${sandbox.ledger().find((entry) => entry.sessionId === id)?.orders[0]?.id}`;
    const cancelled = await until(() => web.page(orderPath), (view) => rowsOf(view, "Order details").Status === "Cancelled");
    expect(rowsOf(cancelled, "Order details")).not.toHaveProperty("Reason");
    expect((await fetch(sandbox.origin + path)).status).toBe(404);
    expectLedger(sandbox, id, { submits: 1, orders: 1, net: 0 });
  },

  "BN-SHIPPED": async () => {
    const { id, path } = await web.quote("BN-SHIPPED");
    await web.pay(path);
    await expectConfirmed(id, "BN-SHIPPED", await web.page(path));
    const shown = await until(() => web.page(path), (view) => rowsOf(view, "Order details").Delivery === "Delivered");
    expect(rowsOf(shown, "Order details")).toMatchObject({ Status: "Placed", Carrier: "Sandbox Post", "Tracking number": expect.stringMatching(/^TRK_[A-Z]{12}$/) });
  },
};

describe("web page scenarios", () => {
  it.concurrent.each(SCENARIOS.map(({ sku }) => sku))("%s", (sku) => checks[sku]());
});
