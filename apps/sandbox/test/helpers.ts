import { setTimeout as sleep } from "node:timers/promises";
import { BROWSERNET_USER_AGENT, SCENARIOS, type LedgerEntry, type ScenarioSku } from "@browsernet/contracts";
import { expect } from "vitest";
import { z } from "zod";
import type { Sandbox } from "../src/index.ts";

export const CARD = { number: "4000009990001984", exp: "12 / 30", cvc: "123", name: "Ada Lovelace", zip: "62701" };
export const HUMAN_AGENT = "Mozilla/5.0 (Macintosh) Chrome/150.0 Safari/537.36";

export const priceOf = (sku: ScenarioSku): number => {
  const scenario = SCENARIOS.find((entry) => entry.sku === sku);
  if (!scenario) throw new Error(`No scenario ${sku}`);
  return scenario.price;
};
export const taxOn = (subtotal: number): number => Math.round(subtotal * 0.08);
/** Standard delivery, quantity one. */
export const fullPrice = (sku: ScenarioSku): number => priceOf(sku) + taxOn(priceOf(sku)) + 500;

export function ledgerRow(sandbox: Sandbox, sessionId: string): LedgerEntry {
  const row = sandbox.ledger().find((entry) => entry.sessionId === sessionId);
  if (!row) throw new Error(`No ledger row for ${sessionId}`);
  return row;
}

export function expectLedger(sandbox: Sandbox, id: string, expected: { submits: number; distinct?: number; orders: number; net?: number }): void {
  const row = ledgerRow(sandbox, id);
  expect({ submits: row.submits, distinct: row.distinctSubmits, orders: row.orders.length }).toEqual({
    submits: expected.submits,
    distinct: expected.distinct ?? expected.submits,
    orders: expected.orders,
  });
  expect(row.orders.reduce((sum, order) => sum + order.charged - order.refunded, 0)).toBe(expected.net ?? 0);
  expect(row.userAgents).toEqual([BROWSERNET_USER_AGENT]);
}

/** Polls until `read` returns something `done` accepts. */
export async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (performance.now() > deadline) throw new Error(`Condition not met in time. Last value: ${JSON.stringify(value)}`);
    await sleep(20);
  }
}

/* ---------- UCP ---------- */

const TotalEntry = z.object({ type: z.string(), amount: z.number().int(), lines: z.array(z.object({ amount: z.number().int() })).optional() });
const TotalList = z.array(TotalEntry).refine((entries) => {
  const total = entries.filter((entry) => entry.type === "total");
  const rest = entries.filter((entry) => entry.type !== "total").reduce((sum, entry) => sum + entry.amount, 0);
  const linesAddUp = entries.every((entry) => !entry.lines || entry.lines.reduce((sum, line) => sum + line.amount, 0) === entry.amount);
  return total.length === 1 && total[0]?.amount === rest && linesAddUp;
}, "totals must add up");
const Message = z.object({ type: z.string(), code: z.string(), content: z.string(), severity: z.string().optional(), path: z.string().optional() });

/** Strict about what UCP requires, so every test that reads a checkout also checks its shape. */
export const CheckoutSchema = z.looseObject({
  ucp: z.looseObject({
    version: z.literal("2026-08-25"),
    status: z.literal("success"),
    payment_handlers: z.record(z.string(), z.array(z.looseObject({ id: z.string(), version: z.string(), config: z.record(z.string(), z.unknown()) }))),
  }),
  id: z.string().regex(/^chk_[a-z]{26}$/),
  status: z.enum(["incomplete", "requires_escalation", "ready_for_complete", "complete_in_progress", "completed", "canceled"]),
  currency: z.literal("USD"),
  line_items: z
    .array(z.looseObject({ id: z.string(), item: z.object({ id: z.string(), title: z.string(), price: z.number().int() }), quantity: z.number().int() }))
    .length(1),
  totals: TotalList,
  messages: z.array(Message).optional(),
  links: z.array(z.object({ type: z.string(), url: z.url() })),
  order: z.object({ id: z.string(), permalink_url: z.url() }).optional(),
  continue_url: z.url().optional(),
  fulfillment: z
    .object({
      methods: z.array(
        z.looseObject({
          id: z.string(),
          groups: z.array(
            z.looseObject({
              id: z.string(),
              selected_option_id: z.string().optional(),
              options: z.array(z.looseObject({ id: z.string(), totals: z.array(TotalEntry) })),
            }),
          ),
        }),
      ),
    })
    .optional(),
});
export type Checkout = z.infer<typeof CheckoutSchema>;

export const OrderSchema = z.looseObject({
  id: z.string(),
  checkout_id: z.string(),
  permalink_url: z.url(),
  status: z.enum(["placed", "cancelled"]),
  currency: z.literal("USD"),
  line_items: z.array(z.looseObject({ quantity: z.object({ original: z.number(), total: z.number(), fulfilled: z.number() }), status: z.string() })),
  fulfillment: z.looseObject({
    events: z.array(
      z.looseObject({
        id: z.string(),
        occurred_at: z.iso.datetime(),
        type: z.string(),
        line_items: z.array(z.object({ id: z.string(), quantity: z.number().int().min(1) })),
        tracking_number: z.string(),
        tracking_url: z.url(),
        carrier: z.string(),
      }),
    ),
  }),
  adjustments: z.array(z.looseObject({ id: z.string(), type: z.string(), description: z.string().optional(), status: z.string(), occurred_at: z.iso.datetime(), totals: z.array(TotalEntry).optional() })),
  totals: TotalList,
});

export const BUYER = { email: "ada@example.com", first_name: "Ada", last_name: "Lovelace", phone_number: "+15555550100" };
export const DESTINATION = {
  street_address: "1 Main St",
  address_locality: "Springfield",
  address_region: "IL",
  postal_code: "62701",
  address_country: "US",
};

export const totalOf = (checkout: Pick<Checkout, "totals">, type = "total"): number | undefined =>
  checkout.totals.find((entry) => entry.type === type)?.amount;
export const codesOf = (checkout: Checkout): string[] => (checkout.messages ?? []).filter((message) => message.type === "error").map((message) => message.code);

let keys = 0;
export const newKey = (): string => `key-${process.pid}-${++keys}`;

export interface HttpAnswer {
  status: number;
  body: unknown;
}

export function ucpClient(sandbox: Sandbox) {
  const base = `${sandbox.origin}/ucp`;

  async function call(method: string, url: string, options: { body?: unknown; key?: string | null; headers?: Record<string, string> } = {}): Promise<HttpAnswer> {
    const { body, key = newKey(), headers = {} } = options;
    const response = await fetch(url.startsWith("http") ? url : base + url, {
      method,
      headers: {
        "user-agent": BROWSERNET_USER_AGENT,
        "ucp-agent": 'profile="https://browsernet.example/.well-known/ucp"',
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(method === "GET" || key === null ? {} : { "idempotency-key": key }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }

  async function checkout(answer: Promise<HttpAnswer>, status = 200): Promise<Checkout> {
    const { status: actual, body } = await answer;
    expect(actual, JSON.stringify(body)).toBe(status);
    return CheckoutSchema.parse(body);
  }

  const lines = (sku: string, quantity = 1) => ({ line_items: [{ item: { id: sku }, quantity }] });
  const input = (sku: string, option?: string, quantity = 1) => ({
    ...lines(sku, quantity),
    buyer: BUYER,
    fulfillment: { methods: [{ type: "shipping", destinations: [DESTINATION], ...(option ? { groups: [{ id: "package_1", selected_option_id: option }] } : {}) }] },
  });
  const get = (id: string) => checkout(call("GET", `/checkout-sessions/${id}`));
  const create = (sku: string, quantity = 1) => checkout(call("POST", "/checkout-sessions", { body: lines(sku, quantity) }), 201);
  const update = (id: string, sku: string, option?: string, quantity = 1) => checkout(call("PUT", `/checkout-sessions/${id}`, { body: input(sku, option, quantity) }));

  /** What a careful client sees when it quotes: the update response that is ready to complete. */
  async function quote(sku: string, quantity = 1): Promise<Checkout> {
    const created = await create(sku, quantity);
    const ready = await update(created.id, sku, undefined, quantity);
    expect(ready.status).toBe("ready_for_complete");
    return ready;
  }

  const tokenizeUrl = (from: Checkout): string => z.string().parse(from.ucp.payment_handlers["dev.browsernet.sandbox_card"]?.[0]?.config.tokenize_url);

  const tokenize = (from: Checkout, card: Record<string, unknown> = {}): Promise<HttpAnswer> =>
    call("POST", tokenizeUrl(from), {
      key: null,
      body: { checkout_id: from.id, number: CARD.number, exp_month: 12, exp_year: 2030, cvc: CARD.cvc, name: CARD.name, postal_code: CARD.zip, ...card },
    });
  const token = async (from: Checkout): Promise<string> => z.object({ token: z.string() }).parse((await tokenize(from)).body).token;

  const payment = (value: string) => ({
    payment: {
      instruments: [
        {
          id: "pi_1",
          handler_id: "sandbox_card_1",
          type: "card",
          selected: true,
          display: { brand: "visa", last_digits: "1984" },
          credential: { type: "token", token: value },
        },
      ],
    },
  });
  const complete = (id: string, value: string, key = newKey()) => call("POST", `/checkout-sessions/${id}/complete`, { key, body: payment(value) });
  const order = async (id: string) => {
    const { status, body } = await call("GET", `/orders/${id}`);
    expect(status).toBe(200);
    return OrderSchema.parse(body);
  };

  return { call, checkout, input, get, create, update, quote, tokenizeUrl, tokenize, token, payment, complete, order };
}
export type UcpClient = ReturnType<typeof ucpClient>;

/* ---------- Web pages over plain HTTP ---------- */

const unescape = (text: string): string =>
  text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
const textOf = (markup: string): string => unescape(markup.replace(/<[^>]+>/g, "")).trim();

export interface PageView {
  status: number;
  html: string;
  step: string | null;
}

/** Rows of a labelled table, as header text to value text. */
export function rowsOf(page: PageView, table: "Order summary" | "Order details"): Record<string, string> {
  const body = new RegExp(`<table aria-label="${table}">([\\s\\S]*?)</table>`).exec(page.html)?.[1] ?? "";
  return Object.fromEntries([...body.matchAll(/<th scope="row"[^>]*>(.*?)<\/th><td[^>]*>(.*?)<\/td>/g)].map((match) => [textOf(match[1] ?? ""), textOf(match[2] ?? "")]));
}

export function itemOf(page: PageView): { sku: string; cells: string[] } {
  const match = /<tr data-sku="([^"]+)">(.*?)<\/tr>/.exec(page.html);
  return { sku: match?.[1] ?? "", cells: [...(match?.[2] ?? "").matchAll(/<td>(.*?)<\/td>/g)].map((cell) => textOf(cell[1] ?? "")) };
}

export const CONTACT_FORM = {
  email: "ada@example.com",
  first_name: "Ada",
  last_name: "Lovelace",
  phone: "+1 555 555 0100",
  address1: "1 Main St",
  address2: "",
  city: "Springfield",
  region: "IL",
  postal_code: "62701",
  country: "US",
};
export const PAY_FORM = { card_number: CARD.number, card_exp: CARD.exp, card_cvc: CARD.cvc, card_name: CARD.name, card_zip: CARD.zip };

export function webClient(sandbox: Sandbox, userAgent: string = BROWSERNET_USER_AGENT) {
  async function page(path: string): Promise<PageView> {
    const response = await fetch(new URL(path, sandbox.origin), { headers: { "user-agent": userAgent }, redirect: "manual" });
    const html = await response.text();
    return { status: response.status, html, step: /<main data-step="([a-z_0-9]+)">/.exec(html)?.[1] ?? null };
  }

  function post(path: string, fields: Record<string, string>): Promise<Response> {
    return fetch(new URL(path, sandbox.origin), {
      method: "POST",
      headers: { "user-agent": userAgent },
      body: new URLSearchParams(fields),
      redirect: "manual",
    });
  }

  /** Posts a form and expects to be sent back to the checkout page, without opening it. */
  async function submit(path: string, fields: Record<string, string>): Promise<string> {
    const response = await post(path, fields);
    expect(response.status).toBe(303);
    const location = response.headers.get("location") ?? "";
    expect(location).toMatch(/^\/checkout\/chk_[a-z]{26}$/);
    return location;
  }

  const addToCart = (sku: string, quantity = 1) => submit("/cart", { sku, quantity: String(quantity) });

  /** Walks to the payment step and opens it once, as a quote does. */
  async function quote(sku: string, quantity = 1): Promise<{ id: string; path: string; page: PageView }> {
    const path = await addToCart(sku, quantity);
    await submit(`${path}/contact`, CONTACT_FORM);
    await submit(`${path}/shipping`, { delivery: "standard" });
    const view = await page(path);
    expect(view.step).toBe("payment");
    return { id: path.replace("/checkout/", ""), path, page: view };
  }

  return { page, post, submit, addToCart, quote, pay: (path: string, fields: Record<string, string> = PAY_FORM) => post(`${path}/pay`, fields) };
}
export type WebClient = ReturnType<typeof webClient>;
