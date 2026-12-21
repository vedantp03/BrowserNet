import { randomBytes } from "node:crypto";
import type { CardDetails, Merchant, Order } from "@browsernet/contracts";
import type { HttpClient, HttpRequest, LostReason } from "./http.ts";
import { cleanText, merchantUrl, readGrandTotal, type CardHandler } from "./mapping.ts";
import { readCancellation, readShipment } from "./order-news.ts";
import {
  CapabilitySchema,
  CHECKOUT_CAPABILITY,
  messagesOfRefusal,
  OrderResponseSchema,
  parseCheckoutBody,
  ProfileSchema,
  ServiceSchema,
  SHOPPING_SERVICE,
  TokenSchema,
  UCP_VERSION,
  type Checkout,
  type Message,
} from "./wire.ts";

export type Reply =
  | { kind: "checkout"; checkout: Checkout }
  | { kind: "error"; messages: Message[]; continueUrl: string | null }
  | { kind: "refused"; status: number; messages: Message[] }
  | { kind: "lost"; reason: LostReason };

export type Discovery =
  | { kind: "found"; endpoint: string }
  | { kind: "unsupported"; detail: string }
  | { kind: "refused"; status: number }
  | { kind: "lost"; reason: LostReason };

export type Tokenized =
  | { kind: "token"; token: string }
  | { kind: "refused"; status: number }
  /** The token contains the card number, so it must not be stored. */
  | { kind: "unsafe" }
  | { kind: "lost"; reason: LostReason };

/**
 * Letters only. A UUID can contain a long digit run that passes the Luhn check, and core refuses to
 * store any route state that does.
 */
export function createIdempotencyKey(): string {
  return randomBytes(20).toString("hex").replace(/\d/g, (digit) => String.fromCharCode("g".charCodeAt(0) + Number(digit)));
}

/** Null unless the URL is on the merchant's registered origin and can be extended with a path. */
export function checkEndpoint(raw: string, merchant: Merchant): string | null {
  const url = merchantUrl(raw, merchant.origin);
  if (url === null || url.includes("?") || url.includes("#")) return null;
  return url.replace(/\/+$/, "");
}

export async function discover(http: HttpClient, merchant: Merchant, signal: AbortSignal, timeoutMs: number): Promise<Discovery> {
  const result = await http({ method: "GET", url: `${merchant.origin}/.well-known/ucp`, signal, timeoutMs, sameOriginRedirects: 3 });
  if (result.kind === "lost") {
    // Shops that answer every unknown path with a web page, or send it elsewhere, simply have no profile.
    if (result.reason === "content_type" || result.reason === "redirect") {
      return { kind: "unsupported", detail: "The merchant publishes no UCP profile." };
    }
    return result;
  }
  if (result.status === 404 || result.status === 410) return { kind: "unsupported", detail: "The merchant publishes no UCP profile." };
  if (result.status >= 400) return { kind: "refused", status: result.status };

  const profile = ProfileSchema.safeParse(result.body);
  if (!profile.success) return { kind: "lost", reason: "malformed" };
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const service = list(profile.data.ucp.services[SHOPPING_SERVICE])
    .map((entry) => ServiceSchema.safeParse(entry).data)
    .find((entry) => entry?.transport === "rest" && entry.version === UCP_VERSION && entry.endpoint !== undefined);
  const hasCheckout = list(profile.data.ucp.capabilities[CHECKOUT_CAPABILITY]).some(
    (entry) => CapabilitySchema.safeParse(entry).data?.version === UCP_VERSION,
  );
  if (service?.endpoint === undefined || !hasCheckout) {
    return { kind: "unsupported", detail: `The merchant offers no UCP ${UCP_VERSION} checkout over REST.` };
  }
  const endpoint = checkEndpoint(service.endpoint, merchant);
  if (endpoint === null) return { kind: "unsupported", detail: "The merchant's UCP endpoint is not on its registered origin." };
  return { kind: "found", endpoint };
}

export interface CheckoutApi {
  create(body: object): Promise<Reply>;
  get(sessionId: string): Promise<Reply>;
  update(sessionId: string, body: object): Promise<Reply>;
  /** Sends exactly these bytes with exactly this key. The only way anything here submits a payment. */
  complete(sessionId: string, body: string, idempotencyKey: string): Promise<Reply>;
  /** Null when the order endpoint gives no usable answer about this order. */
  order(orderId: string, sessionId: string): Promise<Order | null>;
  tokenize(handler: CardHandler, sessionId: string, card: CardDetails): Promise<Tokenized>;
}

export function createCheckoutApi(options: {
  http: HttpClient;
  endpoint: string;
  merchant: Merchant;
  signal: AbortSignal;
  requestTimeoutMs: number;
  completeTimeoutMs: number;
}): CheckoutApi {
  const { http, endpoint, merchant, signal } = options;
  const sessions = `${endpoint}/checkout-sessions`;

  async function call(request: Omit<HttpRequest, "signal" | "timeoutMs">, sessionId: string | null, timeoutMs = options.requestTimeoutMs): Promise<Reply> {
    const result = await http({ ...request, signal, timeoutMs });
    if (result.kind === "lost") return result;
    if (result.status >= 400) return { kind: "refused", status: result.status, messages: messagesOfRefusal(result.body) };
    const parsed = parseCheckoutBody(result.body);
    if (parsed.kind === "invalid") return { kind: "lost", reason: "malformed" };
    // Another checkout's state says nothing about ours.
    if (parsed.kind === "checkout" && sessionId !== null && parsed.checkout.id !== sessionId) return { kind: "lost", reason: "malformed" };
    return parsed;
  }

  return {
    create: (body) =>
      call({ method: "POST", url: sessions, body: JSON.stringify(body), idempotencyKey: createIdempotencyKey() }, null),
    get: (sessionId) => call({ method: "GET", url: `${sessions}/${encodeURIComponent(sessionId)}`, sameOriginRedirects: 3 }, sessionId),
    update: (sessionId, body) =>
      call(
        { method: "PUT", url: `${sessions}/${encodeURIComponent(sessionId)}`, body: JSON.stringify(body), idempotencyKey: createIdempotencyKey() },
        sessionId,
      ),
    complete: (sessionId, body, idempotencyKey) =>
      call({ method: "POST", url: `${sessions}/${encodeURIComponent(sessionId)}/complete`, body, idempotencyKey, sendOnce: true }, sessionId, options.completeTimeoutMs),

    async order(orderId, sessionId) {
      const url = `${endpoint}/orders/${encodeURIComponent(orderId)}`;
      const result = await http({ method: "GET", url, signal, timeoutMs: options.requestTimeoutMs, sameOriginRedirects: 3 });
      if (result.kind === "lost" || result.status >= 400) return null;
      const parsed = OrderResponseSchema.safeParse(result.body);
      if (!parsed.success || parsed.data.id !== orderId) return null;
      if (parsed.data.checkout_id !== undefined && parsed.data.checkout_id !== sessionId) return null;
      const money = readGrandTotal(parsed.data);
      const refunded = parsed.data.adjustments
        .filter(({ type, status }) => type === "refund" && status === "completed")
        .flatMap(({ totals }) => (totals ?? []).filter(({ type }) => type === "total"))
        .reduce((sum, { amount }) => sum - amount, 0);
      if (money === null || !Number.isSafeInteger(refunded) || refunded < 0) return null;
      const order = toOrder({ id: orderId, permalink: parsed.data.permalink_url, ...money, refunded }, merchant);
      const shipment = readShipment(parsed.data);
      return order && { ...order, ...readCancellation(parsed.data), ...(shipment === undefined ? {} : { shipment }) };
    },

    async tokenize(handler, sessionId, card) {
      const number = card.number.reveal();
      const result = await http({
        method: "POST",
        url: handler.tokenizeUrl,
        signal,
        timeoutMs: options.requestTimeoutMs,
        forbidRedirects: true,
        idempotencyKey: createIdempotencyKey(),
        body: JSON.stringify({
          checkout_id: sessionId,
          number,
          exp_month: card.expMonth,
          exp_year: card.expYear,
          cvc: card.cvc.reveal(),
          name: card.name,
          postal_code: card.postalCode,
        }),
      });
      if (result.kind === "lost") return result;
      if (result.status >= 400) return { kind: "refused", status: result.status };
      const parsed = TokenSchema.safeParse(result.body);
      if (!parsed.success) return { kind: "lost", reason: "malformed" };
      const digits = parsed.data.token.replace(/\D/g, "");
      return digits.includes(number.replace(/\D/g, "")) ? { kind: "unsafe" } : { kind: "token", token: parsed.data.token };
    },
  };
}

/**
 * An order that was placed, as far as is known. `permalinkUrl` is required by the contract, so a link that is missing or on another origin is
 * replaced by the merchant's home page instead of being passed on.
 */
export function toOrder(
  order: { id: string; permalink: string | undefined; total: number; currency: string; refunded: number },
  merchant: Merchant,
): Order | null {
  const id = cleanText(order.id, 120);
  if (id === "") return null;
  return {
    id,
    permalinkUrl: merchantUrl(order.permalink, merchant.origin) ?? `${merchant.origin}/`,
    status: "placed",
    total: order.total,
    currency: order.currency,
    refunded: order.refunded,
  };
}
