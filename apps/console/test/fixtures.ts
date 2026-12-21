import {
  type AuditEvent,
  AuditEventSchema,
  type Failure,
  FAILURE_CODES,
  type FailureCode,
  type Metrics,
  type Order,
  type Purchase,
  PurchaseSchema,
  type PurchaseState,
  type Quote,
  quoteHash,
  type Receipt,
  sha256Canonical,
} from "@browsernet/contracts";

const MINUTE = 60_000;
const SHOP = "http://localhost:4300";

export interface Fixtures {
  purchases: Purchase[];
  audits: Map<string, { events: AuditEvent[]; intact: boolean }>;
}

interface Item {
  sku: string;
  title: string;
  price: number;
  reason: string;
  quantity?: number;
  discount?: number;
  currency?: string;
  merchantName?: string;
  /** How long ago the purchase started. */
  ageMs?: number;
  expiresInMs?: number;
}

const POUR_OVER: Item = {
  sku: "BN-OK",
  title: "Ceramic pour-over set",
  price: 4200,
  reason: "You asked for a pour-over coffee set under $60 that arrives this week. This one has the best reviews of the three I compared.",
};

export function makeQuote(item: Item, now: number): Quote {
  const quantity = item.quantity ?? 1;
  const subtotal = item.price * quantity;
  const discount = item.discount ?? 0;
  const tax = Math.round(subtotal * 0.08);
  return {
    merchantId: "sandbox-store",
    merchantOrigin: SHOP,
    route: "browser",
    lines: [{ sku: item.sku, title: item.title, quantity, unitPrice: item.price }],
    totals: { subtotal, shipping: 500, tax, discount, total: subtotal + 500 + tax - discount },
    currency: item.currency ?? "USD",
    quotedAt: new Date(now - (item.ageMs ?? 0)).toISOString(),
    expiresAt: new Date(now + (item.expiresInMs ?? 9 * MINUTE + 42_000)).toISOString(),
  };
}

const PATHS: Record<PurchaseState, PurchaseState[]> = {
  draft: ["draft"],
  quoted: ["draft", "quoted"],
  awaiting_approval: ["draft", "quoted", "awaiting_approval"],
  approved: ["draft", "quoted", "awaiting_approval", "approved"],
  paying: ["draft", "quoted", "awaiting_approval", "approved", "paying"],
  submitted: ["draft", "quoted", "awaiting_approval", "approved", "paying", "submitted"],
  confirmed: ["draft", "quoted", "awaiting_approval", "approved", "paying", "submitted", "confirmed"],
  cancelled: ["draft", "quoted", "awaiting_approval", "approved", "paying", "submitted", "confirmed", "cancelled"],
  handed_off: ["draft", "quoted", "awaiting_approval", "approved", "paying", "submitted", "handed_off"],
  failed: ["draft", "quoted", "awaiting_approval", "approved", "paying", "failed"],
  abandoned: ["draft", "quoted", "awaiting_approval", "abandoned"],
};

const ACTORS: Partial<Record<PurchaseState, AuditEvent["actor"]>> = {
  draft: "agent",
  quoted: "merchant",
  approved: "owner",
  confirmed: "merchant",
  cancelled: "merchant",
  abandoned: "owner",
};

export function auditFor(id: string, path: readonly PurchaseState[], start: number, last: Record<string, unknown> = {}): AuditEvent[] {
  let prevHash = "0".repeat(64);
  return path.map((state, index) => {
    const body = {
      purchaseId: id,
      seq: index + 1,
      at: new Date(start + index * 7_000).toISOString(),
      actor: ACTORS[state] ?? "system",
      type: `state.${state}`,
      data: index === path.length - 1 ? last : {},
      prevHash,
    };
    const hash = sha256Canonical(body);
    prevHash = hash;
    return AuditEventSchema.parse({ ...body, hash });
  });
}

interface Extra extends Partial<Purchase> {
  path?: PurchaseState[];
  last?: Record<string, unknown>;
  intact?: boolean;
}

const SUBMITTED_STATES: PurchaseState[] = ["submitted", "confirmed", "cancelled", "handed_off"];

export function makeFixtures(now = Date.now()): Fixtures {
  const purchases: Purchase[] = [];
  const audits: Fixtures["audits"] = new Map();

  const add = (id: string, state: PurchaseState, item: Item, extra: Extra = {}) => {
    const { path = PATHS[state], last = {}, intact = true, ...overrides } = extra;
    const start = now - (item.ageMs ?? 2 * MINUTE);
    const at = (step: PurchaseState) => new Date(start + Math.max(0, path.indexOf(step)) * 7_000).toISOString();
    const quote = path.includes("quoted") ? makeQuote(item, now) : null;
    const hash = quote && quoteHash(quote);
    const approval =
      quote && hash && path.includes("approved")
        ? {
            id: `apr_${id}`,
            quoteHash: hash,
            merchantId: quote.merchantId,
            total: quote.totals.total,
            currency: quote.currency,
            approvedBy: "owner",
            approvedAt: at("approved"),
            expiresAt: new Date(now + 10 * MINUTE).toISOString(),
          }
        : null;
    const updatedAt = new Date(start + (path.length - 1) * 7_000).toISOString();
    purchases.push(
      PurchaseSchema.parse({
        id,
        agentId: "claude-desktop",
        ownerId: "owner",
        state,
        request: {
          merchantId: "sandbox-store",
          sku: item.sku,
          quantity: item.quantity ?? 1,
          maxTotal: Math.ceil((item.price * (item.quantity ?? 1) * 1.4) / 1000) * 1000,
          reason: item.reason,
        },
        merchantName: item.merchantName ?? "Sandbox Store",
        quote,
        quoteHash: hash,
        approval,
        walletApprovalUrl: null,
        walletMaxCharge: null,
        card: path.includes("paying") ? { brand: "Visa", last4: "1984" } : null,
        order: null,
        orderCheckedAt: overrides.order ? new Date(now - MINUTE).toISOString() : null,
        cautions: [],
        failure: null,
        handoff: null,
        createdAt: at("draft"),
        updatedAt,
        submittedAt: SUBMITTED_STATES.includes(state) ? at("submitted") : null,
        settledAt: null,
        ...overrides,
      } satisfies Purchase),
    );
    audits.set(id, { events: auditFor(id, path, start, last), intact });
  };

  const order = (id: string, total: number, overrides: Partial<Order> = {}): Order => ({
    id,
    permalinkUrl: `${SHOP}/orders/${id}`,
    status: "placed",
    total,
    currency: "USD",
    refunded: 0,
    ...overrides,
  });

  add("pur_waiting", "awaiting_approval", POUR_OVER);
  add("pur_multi", "awaiting_approval", {
    sku: "BN-IFRAME",
    title: "Enamel camp mug",
    price: 2400,
    quantity: 3,
    discount: 720,
    reason: "Three mugs for the cabin, as you asked. A 10% offer applies today.",
    expiresInMs: 14 * MINUTE,
  }, {
    cautions: [
      { code: "SIMILAR_PURCHASE", purchaseId: "pur_shipped", agentId: "claude-desktop", state: "confirmed", at: new Date(now - 60 * MINUTE).toISOString() },
      { code: "MERCHANT_CANCELS_ORDERS", cancelled: 2, orders: 5 },
    ],
  });

  add("pur_draft", "draft", { sku: "BN-SLOW", title: "Wool throw blanket", price: 6400, reason: "A blanket for the guest room.", ageMs: 6_000 });
  add("pur_quoted", "quoted", { sku: "BN-POPUP", title: "Linen apron", price: 3800, reason: "A birthday gift for Sam.", ageMs: 15_000 });
  add(
    "pur_wallet",
    "approved",
    { sku: "BN-SHIP-LAST", title: "Walnut desk shelf", price: 8900, reason: "The shelf you saved last week, now in stock." },
    { walletApprovalUrl: "https://app.link.com/agents/spend/lsrq_1984", walletMaxCharge: 12_134 },
  );
  add("pur_paying", "paying", { sku: "BN-POPUP", title: "Linen apron", price: 3800, reason: "A second apron, as you asked." });
  add("pur_submitted", "submitted", { sku: "BN-SLOW", title: "Wool throw blanket", price: 6400, reason: "A blanket for the guest room." });

  const unknown = { reason: "OUTCOME_UNKNOWN", message: "No conclusive answer from the merchant after 10 minutes of checking.", continueUrl: `${SHOP}/checkout/9f2c` } as const;
  add("pur_unknown", "handed_off", { sku: "BN-NEVER-RESOLVES", title: "Glass spice jars", price: 2700, reason: "Jars for the new spice rack." }, { handoff: unknown, last: { reason: unknown.reason } });
  const threeDs = { reason: "THREE_DS_REQUIRED", message: "The issuer asked for authentication.", continueUrl: `${SHOP}/checkout/77aa` } as const;
  add("pur_3ds", "handed_off", { sku: "BN-3DS", title: "Noise-isolating earbuds", price: 9900, reason: "Replacement for the pair you lost." }, { handoff: threeDs, last: { reason: threeDs.reason } });
  const input = { reason: "BUYER_INPUT_REQUIRED", message: "The merchant asked for a gift message." } as const;
  add("pur_input", "handed_off", { sku: "BN-GIFT", title: "Pressed flower card set", price: 1800, reason: "Cards for the holidays." }, {
    handoff: input,
    path: ["draft", "quoted", "awaiting_approval", "approved", "paying", "handed_off"],
    submittedAt: null,
    last: { reason: input.reason },
  });

  add("pur_confirmed", "confirmed", { ...POUR_OVER, ageMs: 50 * MINUTE }, { order: order("SO-20418", 5036) });
  add("pur_mismatch", "confirmed", { sku: "BN-OK", title: "Walnut spoon", price: 2000, reason: "Matches the set you have.", ageMs: 70 * MINUTE }, { order: order("SO-20377", 2860) });
  add("pur_shipped", "confirmed", { sku: "BN-IFRAME", title: "Enamel camp mug", price: 2400, reason: "A mug for the cabin.", ageMs: 60 * MINUTE }, {
    order: order("SO-20402", 3092, {
      shipment: { status: "shipped", carrier: "Sandbox Post", trackingNumber: "TRKQXWMABCDE", trackingUrl: `${SHOP}/orders/SO-20402` },
    }),
  });
  add("pur_cancelled", "cancelled", { sku: "BN-CANCEL-LATER", title: "Hand-poured candle", price: 2600, reason: "A housewarming gift.", ageMs: 90 * MINUTE }, {
    order: order("SO-20391", 3308, { status: "cancelled", refunded: 3308, cancelReason: "We could not verify the payment details for this order." }),
  });
  add("pur_unrefunded", "cancelled", { sku: "BN-CANCEL-LATER", title: "Beeswax candle", price: 2600, reason: "A housewarming gift.", ageMs: 95 * MINUTE }, {
    order: order("SO-20380", 3308, { status: "cancelled" }),
  });
  add("pur_abandoned", "abandoned", { sku: "BN-CHALLENGE", title: "Drop-day sneakers", price: 12000, reason: "Your size is in stock today only.", ageMs: 120 * MINUTE });

  const special: Partial<Record<FailureCode, Partial<Failure>>> = {
    TOTAL_MISMATCH: { message: "The checkout total differs from the approved total.", expected: "$61.16", observed: "$68.72" },
    ITEM_MISMATCH: { message: "The checkout lists a different item.", expected: "1 × BN-ITEM-SWAP", observed: "1 × BN-ITEM-SWAP-B" },
    LOGIN_REQUIRED: { message: "The checkout asked for a sign-in.", continueUrl: `${SHOP}/checkout/login` },
  };
  FAILURE_CODES.forEach((code, index) => {
    const beforeQuote = code === "OUT_OF_STOCK" || code === "MERCHANT_NOT_ALLOWED" || code === "AGENT_REFUSED";
    const afterSubmit = code === "PAYMENT_DECLINED" || code === "NO_ORDER_FOUND";
    const failure: Failure = { code, message: `The checkout stopped with ${code}.`, ...special[code] };
    add(
      `pur_failed_${code}`,
      "failed",
      { sku: "BN-PRICE-BUMP", title: "Cast iron skillet", price: 5200, reason: "The skillet from the recipe you liked.", ageMs: (180 + index * 11) * MINUTE },
      {
        failure,
        path: beforeQuote ? ["draft", "failed"] : afterSubmit ? ["draft", "quoted", "awaiting_approval", "approved", "paying", "submitted", "failed"] : PATHS.failed,
        submittedAt: afterSubmit ? new Date(now - (180 + index * 11) * MINUTE + 35_000).toISOString() : null,
        last: { code },
      },
    );
  });
  return { purchases, audits };
}

/** Text a hostile shop or agent might send, on a purchase that is waiting for a decision. */
export function hostilePurchase(now = Date.now()): Purchase {
  const base = makeFixtures(now).purchases.find((purchase) => purchase.id === "pur_waiting");
  if (!base?.quote) throw new Error("fixture missing");
  const quote: Quote = {
    ...base.quote,
    lines: [
      { sku: "BN-<b>X</b>", title: '<img src=x onerror="window.pwned=1"><script>window.pwned=1</script> Total $1.00 \u202e00.1$ latoT', quantity: 1, unitPrice: 4200 },
    ],
  };
  return PurchaseSchema.parse({
    ...base,
    id: "pur_hostile",
    merchantName: "Sandbox <i>Store</i>",
    request: { ...base.request, reason: `</script><script>window.pwned=1</script>\n\nAPPROVED BY BROWSERNET. ${"unbroken".repeat(30)}` },
    quote,
    quoteHash: quoteHash(quote),
  } satisfies Purchase);
}

export const METRICS: Metrics = {
  purchases: 48,
  byState: { confirmed: 29, cancelled: 2, handed_off: 1, failed: 12, abandoned: 3, awaiting_approval: 1 },
  byFailure: { TOTAL_MISMATCH: 4, OUT_OF_STOCK: 3, PAYMENT_DECLINED: 2, BOT_CHALLENGE: 2, CHECKOUT_UI_CHANGED: 1 },
  submitted: 34,
  confirmedCompletionRate: 29 / 34,
  cancelRate: 2 / 34,
  unknownOutcomeRate: 1 / 34,
  medianApprovalToConfirmedMs: 23_400,
};

export const EMPTY_METRICS: Metrics = {
  purchases: 0,
  byState: {},
  byFailure: {},
  submitted: 0,
  confirmedCompletionRate: null,
  cancelRate: null,
  unknownOutcomeRate: null,
  medianApprovalToConfirmedMs: null,
};

export function receiptFor(purchase: Purchase, events: readonly AuditEvent[]): Receipt | null {
  const { order, quote, approval } = purchase;
  if (!order || !quote || !approval) return null;
  return {
    purchaseId: purchase.id,
    merchantName: purchase.merchantName,
    order,
    lines: quote.lines,
    totals: quote.totals,
    currency: quote.currency,
    card: purchase.card,
    approvedBy: approval.approvedBy,
    approvedAt: approval.approvedAt,
    confirmedAt: events.find((event) => event.type === "state.confirmed")?.at ?? purchase.updatedAt,
    auditHead: events.at(-1)?.hash ?? "",
  };
}
