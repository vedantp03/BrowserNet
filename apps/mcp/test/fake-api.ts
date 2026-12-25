import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import type { Product, Purchase, Quote, Receipt } from "@browsernet/contracts";
import { onTestFinished } from "vitest";

export const AGENT_KEY = "agent-key-for-tests";
const AT = "2026-12-21T12:00:00.000Z";

export const QUOTE: Quote = {
  merchantId: "sandbox-store",
  merchantOrigin: "http://localhost:4300",
  route: "ucp",
  lines: [{ sku: "BN-OK", title: "Ceramic pour-over set", quantity: 1, unitPrice: 4200 }],
  totals: { subtotal: 4200, shipping: 500, tax: 336, discount: 0, total: 5036 },
  currency: "USD",
  quotedAt: AT,
  expiresAt: "2026-12-21T12:15:00.000Z",
};

export const PRODUCT: Product = {
  id: "p1",
  title: "Wool socks",
  description: "Warm.",
  rating: { value: 4.5, scale: 5, count: 12 },
  choices: [{ name: "Size", values: [{ label: "M", available: true }, { label: "L", available: false }] }],
  offers: [{ merchantId: "socks.myshopify.com", merchantName: "Socks", sku: "gid://shopify/ProductVariant/1", options: [{ name: "Size", label: "M" }], price: 999, currency: "USD", available: true, condition: "new", url: "https://socks.example/p", imageUrl: null, store: null }],
};

export const ORDER = { id: "ord_1", permalinkUrl: "http://localhost:4300/orders/ord_1", status: "placed", total: 5036, currency: "USD", refunded: 0 } as const;

export function purchase(overrides: Partial<Purchase> = {}): Purchase {
  return {
    id: "pur_1",
    agentId: "agent-a",
    ownerId: "owner",
    state: "awaiting_approval",
    request: { merchantId: "sandbox-store", sku: "BN-OK", quantity: 1, maxTotal: 6000, reason: "The owner asked for it" },
    merchantName: "Sandbox Store",
    hold: null,
    listing: null,
    store: null,
    quote: QUOTE,
    payer: "browsernet",
    quoteHash: "c".repeat(64),
    approval: null,
    walletApprovalUrl: null,
    walletMaxCharge: null,
    orderCheckedAt: null,
    candidates: [],
    payableSince: null,
    payableUntil: null,
    cautions: [],
    review: null,
    card: null,
    order: null,
    failure: null,
    handoff: null,
    createdAt: AT,
    updatedAt: AT,
    submittedAt: null,
    settledAt: null,
    ...overrides,
  };
}

export const RECEIPT: Receipt = {
  purchaseId: "pur_1",
  merchantId: "sandbox-store",
  merchantName: "Sandbox Store",
  order: ORDER,
  lines: QUOTE.lines,
  totals: QUOTE.totals,
  currency: "USD",
  card: { brand: "visa", last4: "1984" },
  isPlayMoney: false,
  approvedBy: "owner",
  approvedAt: AT,
  confirmedAt: AT,
  auditHead: "a".repeat(64),
};

export interface SeenRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: unknown;
}

/** `drop` cuts the connection without an answer. */
export type Answer = { status: number; body: unknown } | { drop: true } | { raw: string; status: number; headers?: Record<string, string> };
export type Responder = (request: SeenRequest) => Answer | Promise<Answer>;

export const ok = (body: unknown, status = 200): Answer => ({ status, body });
export const refusal = (status: number, code: string, message = "A plain sentence"): Answer => ({ status, body: { error: { code, message } } });

export interface FakeApi {
  url: string;
  seen: SeenRequest[];
}

export async function startFakeApi(respond: Responder): Promise<FakeApi> {
  const seen: SeenRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    const entry: SeenRequest = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body: text === "" ? undefined : JSON.parse(text) };
    seen.push(entry);
    const answer = await respond(entry);
    if ("drop" in answer) {
      request.socket.destroy();
    } else if ("raw" in answer) {
      response.writeHead(answer.status, answer.headers).end(answer.raw);
    } else {
      response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
