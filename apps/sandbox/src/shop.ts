import { randomInt } from "node:crypto";
import type { LedgerEntry, Line, SandboxRoute } from "@browsernet/contracts";
import type { Background } from "./background.ts";
import { PRICE_BUMP, SWAPPED_ITEM, type Behavior, type Product } from "./behaviors.ts";
import { contactProblems, EMPTY_CONTACT, type Contact, type StoredCard } from "./validation.ts";

export const CURRENCY = "USD";
export const CARRIER = "Sandbox Post";
const SESSION_TTL_MS = 60 * 60 * 1000;

export type DeliveryId = "standard" | "express";
export const DELIVERY: Readonly<Record<DeliveryId, { title: string; description: string; price: number }>> = {
  standard: { title: "Standard delivery", description: "Arrives in 5 to 7 business days", price: 500 },
  express: { title: "Express delivery", description: "Arrives in 2 business days", price: 1400 },
};

/** The checkout's position, named as the web page's `data-step`. */
export type Step =
  | "contact"
  | "shipping"
  | "payment"
  | "processing"
  | "confirmed"
  | "declined"
  | "three_ds"
  | "login"
  | "challenge"
  | "out_of_stock"
  | "expired";

/** Why a UCP completion was turned down. It holds until the next update. */
export type Refusal = "payment_declined" | "payment_failed" | "total_changed";

type Payment =
  | { kind: "open" }
  | { kind: "refused"; refusal: Refusal }
  | { kind: "processing" }
  | { kind: "three_ds" }
  | { kind: "ordered" }
  | { kind: "canceled" };

export interface Totals {
  subtotal: number;
  /** Null until a delivery option is chosen. */
  shipping: number | null;
  handling: number;
  tax: number;
  total: number;
}

export interface Order {
  id: string;
  session: Session;
  line: Line;
  totals: Totals;
  contact: Contact;
  delivery: DeliveryId;
  charged: number;
  refunded: number;
  status: "placed" | "cancelled";
  cancelledAt: Date | null;
  parcel: { trackingNumber: string; shippedAt: Date; deliveredAt: Date | null } | null;
}

export interface Session {
  readonly id: string;
  readonly route: SandboxRoute;
  readonly product: Product;
  readonly behavior: Behavior;
  readonly expiresAt: Date;
  quantity: number;
  contact: Contact;
  delivery: DeliveryId | null;
  /** How often a payable checkout was shown. Later views can differ from the first. */
  payableViews: number;
  handlingAdded: boolean;
  crashed: boolean;
  payment: Payment;
  card: StoredCard | null;
  order: Order | null;
  /** Problems with the last web form, by field name. */
  formErrors: Readonly<Record<string, string>>;
  submits: number;
  distinctSubmits: number;
  readonly submitKeys: Set<string>;
  readonly userAgents: Set<string>;
  /** Still in the ledger, but no longer served. */
  dropped: boolean;
}

interface Token {
  sessionId: string;
  card: StoredCard;
  used: boolean;
}

/**
 * Letters only. BrowserNet refuses to store digit runs that look like card numbers, and a random
 * ID with digits would occasionally be one.
 */
function randomId(prefix: string, length: number): string {
  let id = `${prefix}_`;
  for (let i = 0; i < length; i++) id += String.fromCharCode(97 + randomInt(26));
  return id;
}

export function lineOf(session: Session): Line {
  const { product, behavior, quantity } = session;
  const changed = session.payableViews >= 2;
  const item = changed && behavior.afterQuote === "item_swap" ? SWAPPED_ITEM : product;
  const unitPrice = product.price + (changed && behavior.afterQuote === "price_bump" ? PRICE_BUMP : 0);
  return { sku: item.sku, title: item.title, quantity, unitPrice };
}

export function totalsOf(session: Session): Totals {
  const line = lineOf(session);
  const subtotal = line.unitPrice * line.quantity;
  const tax = Math.floor((subtotal * 8 + 50) / 100);
  const shipping = session.delivery ? DELIVERY[session.delivery].price : null;
  const handling = session.handlingAdded ? session.behavior.handlingFee : 0;
  return { subtotal, shipping, handling, tax, total: subtotal + (shipping ?? 0) + handling + tax };
}

export function stepOf(session: Session, now: Date = new Date()): Step {
  switch (session.payment.kind) {
    case "ordered":
      return "confirmed";
    case "processing":
      return "processing";
    case "canceled":
      return "expired";
    case "three_ds":
      return now >= session.expiresAt ? "expired" : "three_ds";
    case "refused":
      if (now >= session.expiresAt) return "expired";
      return session.payment.refusal === "payment_declined" ? "declined" : "payment";
    case "open":
      if (now >= session.expiresAt) return "expired";
      if (session.behavior.gate) return session.behavior.gate;
      if (session.behavior.afterQuote === "out_of_stock" && session.payableViews >= 2) return "out_of_stock";
      if (Object.keys(contactProblems(session.contact)).length > 0) return "contact";
      return session.delivery ? "payment" : "shipping";
  }
}

export function isPayable(session: Session): boolean {
  return session.payment.kind === "open" && stepOf(session) === "payment";
}

/** Whether the buyer may still change the contact, address or delivery. */
export function isEditable(session: Session): boolean {
  const step = stepOf(session);
  return step === "contact" || step === "shipping" || step === "payment";
}

/** Lets a buyer try again after a completion was turned down. */
export function reopen(session: Session): void {
  if (session.payment.kind === "refused") session.payment = { kind: "open" };
}

export class Shop {
  readonly #background: Background;
  readonly #sessions = new Map<string, Session>();
  readonly #orders = new Map<string, Order>();
  readonly #tokens = new Map<string, Token>();

  constructor(background: Background) {
    this.#background = background;
  }

  open(route: SandboxRoute, product: Product, quantity: number, userAgent: string): Session {
    const session: Session = {
      id: randomId("chk", 26),
      route,
      product,
      behavior: product.behavior,
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
      quantity,
      contact: EMPTY_CONTACT,
      delivery: null,
      payableViews: 0,
      handlingAdded: false,
      crashed: false,
      payment: { kind: "open" },
      card: null,
      order: null,
      formErrors: {},
      submits: 0,
      distinctSubmits: 0,
      submitKeys: new Set(),
      userAgents: new Set([userAgent]),
      dropped: false,
    };
    this.#sessions.set(session.id, session);
    return session;
  }

  session(id: string): Session | undefined {
    const session = this.#sessions.get(id);
    return session?.dropped ? undefined : session;
  }

  order(id: string): Order | undefined {
    return this.#orders.get(id);
  }

  /** Call as soon as a submission's headers arrive. A null key is a web form post, which is always a new submission. */
  countSubmission(session: Session, key: string | null): void {
    session.submits += 1;
    if (key !== null && session.submitKeys.has(key)) return;
    if (key !== null) session.submitKeys.add(key);
    session.distinctSubmits += 1;
  }

  issueToken(session: Session, card: StoredCard): string {
    const token = randomId("tok", 24);
    this.#tokens.set(token, { sessionId: session.id, card, used: false });
    return token;
  }

  /** Uses the token up. Null when it is unknown, already used, or for another checkout. */
  redeemToken(session: Session, value: string): StoredCard | null {
    const token = this.#tokens.get(value);
    if (!token || token.used || token.sessionId !== session.id) return null;
    token.used = true;
    return token.card;
  }

  /**
   * The first submission of a crashing shop is lost before anyone reads it.
   * Returns true when the connection has to be dropped.
   */
  crash(session: Session): boolean {
    if (session.behavior.submit !== "crash" || session.crashed) return false;
    session.crashed = true;
    if (session.route === "browser") {
      session.payment = { kind: "processing" };
      this.#background.later(session.behavior.settleMs, () => {
        session.payment = { kind: "canceled" };
      });
    }
    return true;
  }

  /** Takes the payment. The caller has checked `isPayable` in the same tick. */
  async pay(session: Session, card: StoredCard): Promise<"answer" | "drop"> {
    const { behavior } = session;
    session.card = card;
    switch (behavior.submit) {
      case "decline":
        session.payment = { kind: "refused", refusal: "payment_declined" };
        return "answer";
      case "authenticate":
        session.payment = { kind: "three_ds" };
        return "answer";
      case "place_later":
        session.payment = { kind: "processing" };
        this.#background.later(behavior.settleMs, () => this.#placeOrder(session));
        return "answer";
      case "place_then_hide":
        this.#placeOrder(session);
        session.payment = { kind: "processing" };
        return "drop";
      case "place_then_drop":
        this.#placeOrder(session);
        return "drop";
      case "crash":
      case "place":
        session.payment = { kind: "processing" };
        await this.#background.pause(behavior.submitMs);
        this.#placeOrder(session);
        return "answer";
    }
  }

  refuse(session: Session, refusal: Refusal): void {
    session.payment = { kind: "refused", refusal };
  }

  /** The owner finished 3-D Secure. Does nothing unless the issuer is waiting for it. */
  authenticate(session: Session): void {
    if (stepOf(session) === "three_ds") this.#placeOrder(session);
  }

  ledger(): LedgerEntry[] {
    return [...this.#sessions.values()].map((session) => ({
      sessionId: session.id,
      route: session.route,
      sku: session.product.sku,
      submits: session.submits,
      distinctSubmits: session.distinctSubmits,
      orders: [...this.#orders.values()]
        .filter((order) => order.session === session)
        .map(({ id, totals, charged, refunded, status }) => ({ id, total: totals.total, charged, refunded, status })),
      userAgents: [...session.userAgents],
    }));
  }

  reset(): void {
    this.#sessions.clear();
    this.#orders.clear();
    this.#tokens.clear();
  }

  #placeOrder(session: Session): void {
    if (session.order || !session.delivery) throw new Error("A checkout can place one order, after choosing delivery");
    const totals = totalsOf(session);
    const order: Order = {
      id: randomId("ord", 16),
      session,
      line: lineOf(session),
      totals,
      contact: session.contact,
      delivery: session.delivery,
      charged: totals.total,
      refunded: 0,
      status: "placed",
      cancelledAt: null,
      parcel: null,
    };
    session.order = order;
    session.payment = { kind: "ordered" };
    this.#orders.set(order.id, order);
    if (session.behavior.cancelsAfterMs !== null) {
      this.#background.later(session.behavior.cancelsAfterMs, () => {
        order.status = "cancelled";
        order.refunded = order.charged;
        order.cancelledAt = new Date();
        session.dropped = session.behavior.dropsCheckout;
      });
    }
    const { shipsAfterMs } = session.behavior;
    if (shipsAfterMs !== null) {
      this.#background.later(shipsAfterMs, () => {
        const parcel = { trackingNumber: randomId("trk", 12).toUpperCase(), shippedAt: new Date(), deliveredAt: null };
        order.parcel = parcel;
        this.#background.later(shipsAfterMs, () => {
          order.parcel = { ...parcel, deliveredAt: new Date() };
        });
      });
    }
  }
}
