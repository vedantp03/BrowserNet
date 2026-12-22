import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Merchant, Quote } from "@browsernet/contracts";

export const TOTALS = { subtotal: 4000, shipping: 500, tax: 320, discount: 0, total: 4820 };
export const CHECKOUT_PATH = "/checkout/chk_test";

export interface Hit {
  method: string;
  path: string;
  body: string;
  userAgent: string;
}

export interface ShopPages {
  /**
   * Keeps a stream open for `push`. Off by default, because the stream takes up the spare connection
   * that Chrome needs to repeat a dropped post, and would hide that from the tests.
   */
  live?: boolean;
  title?: string;
  /** HTML added at the end of the payment page. Scripts here run after the form exists. */
  extra?: string;
  /** Replaces the inline card fields. */
  cardFields?: string;
  payAction?: string;
  /** Answers `GET` of the checkout after a payment arrived. */
  afterPay?: "confirmed" | "processing" | "payment";
  onPay?: (req: IncomingMessage, res: ServerResponse) => void;
  /** Extra addresses, on the shop's origin and on the payment origin. */
  routes?: Record<string, (req: IncomingMessage, res: ServerResponse) => void>;
}

export interface Shop {
  merchant: Merchant;
  origin: string;
  payment: string;
  rogue: string;
  checkoutUrl: string;
  quote: Quote;
  hits: Hit[];
  rogueHits: Hit[];
  /** Payment posts that reached the merchant. */
  posts(): Hit[];
  /** Runs script in every open payment page, and resolves once a page says that it ran. */
  push(script: string): Promise<void>;
  close(): Promise<void>;
}

const input = (id: string, label: string) => `<p><label for="${id}">${label}</label> <input id="${id}" name="${id}"></p>`;
export const CARD_FIELDS = [
  input("number", "Card number"),
  input("exp", "Expiration date (MM / YY)"),
  input("cvc", "Security code"),
  input("holder", "Name on card"),
  input("zip", "Billing ZIP"),
].join("");

const page = (body: string) => `<!doctype html><html><head><link rel="icon" href="data:,"></head><body>${body}</body></html>`;

export function sendHtml(res: ServerResponse, body: string, status = 200): void {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(page(body));
}

const summary = (title: string) => `<table aria-label="Order summary">
<tr><th>Item</th><th>Quantity</th><th>Unit price</th></tr>
<tr data-sku="SKU-1"><td>${title}</td><td>1</td><td>$40.00</td></tr>
<tr><th colspan="2">Subtotal</th><td>$40.00</td></tr><tr><th colspan="2">Shipping</th><td>$5.00</td></tr>
<tr><th colspan="2">Tax</th><td>$3.20</td></tr><tr><th colspan="2">Total</th><td id="total">$48.20</td></tr></table>`;

const LISTEN = `<script>new EventSource("/push").onmessage = (event) => { (0, eval)(JSON.parse(event.data)); fetch("/ack"); };</script>`;

const ORDER = `<table><tr><th>Order number</th><td data-order-id="ord_1">ord_1</td></tr>
<tr><th>Status</th><td data-order-status="Placed">Placed</td></tr><tr><th>Total</th><td>$48.20</td></tr><tr><th>Refunded</th><td>$0.00</td></tr></table>`;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return `http://localhost:${address.port}`;
}

/** Keeps connections alive, unlike the sandbox, because that is where browsers repeat requests by themselves. */
export async function startShop(pages: ShopPages | ((origins: { shop: string; payment: string; rogue: string }) => ShopPages) = {}): Promise<Shop> {
  const hits: Hit[] = [];
  const rogueHits: Hit[] = [];
  const streams = new Set<ServerResponse>();
  let acknowledge: (() => void) | null = null;
  let config: ShopPages = {};
  let paid = false;

  const record = (into: Hit[], handle: (req: IncomingMessage, res: ServerResponse, path: string) => void) =>
    createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const path = req.url ?? "";
        into.push({ method: req.method ?? "", path, body: Buffer.concat(chunks).toString(), userAgent: req.headers["user-agent"] ?? "" });
        handle(req, res, path);
      });
    });

  const shop = record(hits, (req, res, path) => {
    const custom = config.routes?.[path];
    if (custom) return custom(req, res);
    if (path === "/products/SKU-1") {
      return sendHtml(res, `<main><form method="post" action="/cart"><label>Quantity <input name="quantity" value="1"></label><button>Add to cart</button></form></main>`);
    }
    if (path === "/cart") return void res.writeHead(303, { location: CHECKOUT_PATH }).end();
    if (path === "/push") {
      res.writeHead(200, { "content-type": "text/event-stream" }).write(":\n\n");
      streams.add(res);
      return void res.on("close", () => streams.delete(res));
    }
    if (path === "/ack") {
      acknowledge?.();
      return void res.writeHead(204).end();
    }
    if (path === `${CHECKOUT_PATH}/pay` && req.method === "POST") {
      paid = true;
      return config.onPay ? config.onPay(req, res) : void res.writeHead(303, { location: CHECKOUT_PATH }).end();
    }
    if (path === "/orders/ord_1") return sendHtml(res, `<main>${ORDER}</main>`);
    if (path !== CHECKOUT_PATH) return sendHtml(res, "<main>Not found</main>", 404);
    const step = paid ? (config.afterPay ?? "confirmed") : "payment";
    if (step === "processing") return sendHtml(res, `<main data-step="processing">${summary("Mug")}</main>`);
    if (step === "confirmed") return sendHtml(res, `<main data-step="confirmed">${ORDER}${summary("Mug")}</main>`);
    return sendHtml(
      res,
      `<main data-step="payment">${summary(config.title ?? "Mug")}
<form id="pay" method="post" action="${config.payAction ?? `${CHECKOUT_PATH}/pay`}">${config.cardFields ?? CARD_FIELDS}<button>Pay now</button></form></main>
${config.live ? LISTEN : ""}${config.extra ?? ""}`,
    );
  });
  const paymentServer = record(hits, (req, res, path) => {
    const custom = config.routes?.[path];
    if (custom) return custom(req, res);
    sendHtml(res, `<form>${CARD_FIELDS}</form>`);
  });
  const rogueServer = record(rogueHits, (_req, res) => sendHtml(res, `<form>${CARD_FIELDS}</form>`));

  const [origin, payment, rogue] = [await listen(shop), await listen(paymentServer), await listen(rogueServer)];
  config = typeof pages === "function" ? pages({ shop: origin, payment, rogue }) : pages;
  const merchant: Merchant = {
    id: "test-shop",
    name: "Test shop",
    origin,
    paymentOrigins: [origin, payment],
    routes: ["browser"],
    browserProfile: "sandbox-store",
    currency: "USD",
    mode: "test",
    payer: "browsernet",
  };
  return {
    merchant,
    origin,
    payment,
    rogue,
    checkoutUrl: origin + CHECKOUT_PATH,
    quote: {
      merchantId: merchant.id,
      merchantOrigin: origin,
      route: "browser",
      lines: [{ sku: "SKU-1", title: "Mug", quantity: 1, unitPrice: 4000 }],
      totals: TOTALS,
      currency: "USD",
      quotedAt: new Date(0).toISOString(),
      expiresAt: new Date(60_000).toISOString(),
    },
    hits,
    rogueHits,
    posts: () => hits.filter((hit) => hit.method === "POST" && hit.path === `${CHECKOUT_PATH}/pay`),
    push: (script) =>
      new Promise((resolve, reject) => {
        if (streams.size === 0) return reject(new Error("push needs a shop with live: true"));
        acknowledge = resolve;
        for (const stream of streams) stream.write(`data: ${JSON.stringify(script)}\n\n`);
      }),
    async close() {
      await Promise.all(
        [shop, paymentServer, rogueServer].map((server) => {
          const closed = new Promise<void>((resolve) => server.close(() => resolve()));
          server.closeAllConnections();
          return closed;
        }),
      );
    },
  };
}
