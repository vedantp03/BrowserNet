import {
  isPlayMoney,
  type AgentConnection,
  type AppInfo,
  type AuditEvent,
  AuditEventSchema,
  type ConnectRequest,
  type Failure,
  FAILURE_CODES,
  type FailureCode,
  type Metrics,
  type Order,
  type OrderCandidate,
  type Purchase,
  PurchaseSchema,
  type PurchaseState,
  type Quote,
  quoteHash,
  type Receipt,
  type Review,
  sha256Canonical,
  type StoreAccountStatus, type TextConversation,
} from "@browsernet/contracts";

const MINUTE = 60_000;
const SHOP = "http://localhost:4300";
const STORE = "https://quietkiln.example";
const STORE_ID = "quiet-kiln.myshopify.com";
export const PAY_URL = `${STORE}/cart/c/only-the-owner-may-see-this`;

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
  /** At a real store, where the owner pays. */
  store?: boolean;
  imageUrl?: string;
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
    merchantId: item.store ? STORE_ID : "sandbox-store",
    merchantOrigin: item.store ? STORE : SHOP,
    route: item.store ? "shop" : "browser",
    lines: [{ sku: item.sku, title: item.title, quantity, unitPrice: item.price, ...(item.imageUrl !== undefined && { imageUrl: item.imageUrl }) }],
    totals: { subtotal, shipping: 500, tax, discount, total: subtotal + 500 + tax - discount },
    currency: item.currency ?? "USD",
    quotedAt: new Date(now - (item.ageMs ?? 0)).toISOString(),
    expiresAt: new Date(now + (item.expiresInMs ?? 9 * MINUTE + 42_000)).toISOString(),
  };
}

const PATHS: Record<PurchaseState, PurchaseState[]> = {
  draft: ["draft"],
  on_hold: ["draft", "on_hold"],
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
          merchantId: item.store ? STORE_ID : "sandbox-store",
          sku: item.sku,
          quantity: item.quantity ?? 1,
          maxTotal: Math.ceil((item.price * (item.quantity ?? 1) * 1.4) / 1000) * 1000,
          reason: item.reason,
        },
        merchantName: item.merchantName ?? (item.store ? "Quiet Kiln" : "Sandbox Store"),
        payer: item.store ? "owner" : "browsernet",
        hold: null,
        listing: null,
        store: item.store === true && quote !== null ? { site: "quietkiln.example", since: "2013-05-02T00:00:00.000Z", ratings: { count: 1082, value: 4.9 } } : null,
        quote,
        quoteHash: hash,
        approval,
        walletApprovalUrl: null,
        walletMaxCharge: null,
        card: path.includes("paying") && !item.store ? { brand: "Visa", last4: "1984" } : null,
        order: null,
        candidates: [],
        payableSince: null,
        payableUntil: null,
        orderCheckedAt: overrides.order ? new Date(now - MINUTE).toISOString() : null,
        cautions: [],
        review: null,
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
      arrival: "Arrives Tue, Jan 5",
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

  const vase: Item = {
    sku: "gid://shopify/ProductVariant/45000000000001",
    title: "Speckled bud vase - Sand / Small",
    price: 1800,
    reason: "A small vase under $30 for the hallway table, as you asked.",
    store: true,
    imageUrl: "https://cdn.shopify.com/s/files/1/0001/vase.png",
    expiresInMs: 11 * 60 * MINUTE,
  };
  const review: Review = {
    summary: "**Order summary**\n\n- 1 x Speckled bud vase\n- Ships from Portland\n\n[Contact the store](https://quietkiln.example/contact)",
    charges: [{ label: "Shipping (Standard)", amount: 500 }, { label: "Estimated taxes", amount: 144 }],
    shipTo: "Alex Example, 1 Example Way, Springfield, IL 62701, US",
    delivery: { name: "Standard", detail: "3 to 5 business days" },
    notices: ["Glazes vary, so each piece looks a little different."],
    policies: [{ title: "Refund policy", url: `${STORE}/policies/refund-policy` }, { title: "Terms of service", url: `${STORE}/policies/terms-of-service` }],
    productUrl: `${STORE}/products/bud-vase`,
  };
  const ownerPays = { reason: "OWNER_PAYMENT", message: "The live checkout matches the approval. The owner pays on the store's page.", continueUrl: PAY_URL } as const;
  const toStore: PurchaseState[] = ["draft", "quoted", "awaiting_approval", "approved", "paying", "handed_off"];
  add("pur_store", "awaiting_approval", vase, { review, cautions: [{ code: "MERCHANT_ASKS_MORE" }] });
  add("pur_topay", "handed_off", { ...vase, ageMs: 4 * MINUTE }, { review, handoff: ownerPays, path: toStore, submittedAt: null, payableSince: new Date(now - 3 * MINUTE).toISOString(), last: { reason: ownerPays.reason } });
  const payable = { review, path: toStore, submittedAt: null, payableSince: new Date(now - 3 * MINUTE).toISOString() };
  const inHistory = (number: string, change: Partial<OrderCandidate> = {}, orderChange: Partial<Order> = {}): OrderCandidate => ({
    order: { ...order(`history-${number}`, 2444), label: `#${number}`, permalinkUrl: `https://shop.example/orders/${number}`, ...orderChange },
    placedAt: new Date(now - 2 * MINUTE).toISOString(),
    items: "1 x Speckled bud vase - Sand / Small",
    exact: true,
    ...change,
  });
  const checkoutOver = { reason: "CHECKOUT_OVER", message: "The store's payment page is closed, and no order has shown up yet." } as const;
  const over = { ...payable, handoff: checkoutOver, payableUntil: new Date(now - MINUTE).toISOString(), last: { reason: ownerPays.reason } };
  add("pur_maybe", "handed_off", { ...vase, ageMs: 5 * MINUTE }, { ...payable, handoff: ownerPays, last: { reason: ownerPays.reason }, candidates: [inHistory("1051", { exact: false, items: "2 x Speckled bud vase - Sand / Small" }, { total: 4388 })] });
  add("pur_over", "handed_off", { ...vase, ageMs: 300 * MINUTE }, over);
  add("pur_which", "handed_off", { ...vase, ageMs: 310 * MINUTE }, { ...over, candidates: [inHistory("1052"), inHistory("1053", {}, { status: "cancelled" })] });
  add("pur_calledoff", "abandoned", { ...vase, ageMs: 130 * MINUTE }, { review, path: [...toStore, "abandoned"], payableSince: new Date(now - 129 * MINUTE).toISOString() });
  add("pur_used", "awaiting_approval", { ...vase, title: "Record player, 1974", price: 9_000, expiresInMs: 11.5 * 60 * MINUTE }, { review, cautions: [{ code: "SECONDHAND" }] });
  const waits = { listing: { title: "Speckled bud vase", price: 1800, currency: "USD" } };
  add("pur_hold", "on_hold", vase, { ...waits, hold: { message: "BrowserNet does not know where to send this, because your Shop account is not connected.", since: new Date(now - MINUTE).toISOString() } });
  add("pur_noaddress", "on_hold", { ...vase, ageMs: 4 * MINUTE }, { ...waits, hold: { message: "Your Shop account has no delivery address. Add one in Shop.", since: new Date(now - 4 * MINUTE).toISOString() } });
  add("pur_play", "awaiting_approval", { ...vase, ageMs: 2 * MINUTE }, { payer: "browsernet", review, cautions: [{ code: "PLAY_MONEY" }] });
  add("pur_played", "confirmed", { ...vase, ageMs: 45 * MINUTE }, { payer: "browsernet", review, cautions: [{ code: "PLAY_MONEY" }], order: { ...order("PLAY-MONEY-1A2B3C", 2444), permalinkUrl: STORE } });
  add("pur_paid", "confirmed", { ...vase, ageMs: 40 * MINUTE }, { review, path: [...toStore, "confirmed"], submittedAt: null, order: { ...order("gid://shopify/Order/6000000000001", 2444), label: "#1042", permalinkUrl: `${STORE}/orders/1042` } });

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
    merchantId: purchase.request.merchantId,
    merchantName: purchase.merchantName,
    order,
    lines: quote.lines,
    totals: quote.totals,
    currency: quote.currency,
    card: isPlayMoney(purchase) ? null : purchase.card,
    isPlayMoney: isPlayMoney(purchase),
    approvedBy: approval.approvedBy,
    approvedAt: approval.approvedAt,
    confirmedAt: events.find((event) => event.type === "state.confirmed")?.at ?? purchase.updatedAt,
    auditHead: events.at(-1)?.hash ?? "",
  };
}

export const STDIO: NonNullable<AppInfo["stdio"]> = { command: "/usr/local/bin/node", args: ["--import", "tsx", "/Users/alex/BrowserNet/apps/mcp/src/main.ts"], env: { BROWSERNET_API_URL: "http://localhost:4100" }, keyVariable: "BROWSERNET_AGENT_KEY" };

export const APP_INFO: AppInfo = {
  mode: "live",
  mcpUrl: "http://localhost:4100/mcp",
  stdio: STDIO,
  hasStoreAccount: true,
  canTextPhones: true,
  hasAccounts: false,
  limits: { perPurchase: 200_000, perDay: 500_000, currency: "USD" },
};

const AT = "2026-01-05T10:00:00.000Z";
const agent = (id: string, name: string, change: Partial<AgentConnection> = {}): AgentConnection => ({ id, name, via: "sign_in", connectedAt: AT, lastUsedAt: null, disconnectedAt: null, signIns: [], ...change });

export const makeAgents = (): AgentConnection[] => [
  agent("claude-desktop", "Claude Desktop", { via: "key", lastUsedAt: "2026-01-06T09:30:00.000Z" }),
  agent("agt_codex", "Codex on the work laptop", { signIns: [{ returnsTo: "127.0.0.1:52001", local: true, at: AT }, { returnsTo: "agents.example", local: false, at: AT }] }),
  agent("agt_old", "Claude Code", { disconnectedAt: "2026-01-06T12:00:00.000Z", signIns: [{ returnsTo: "localhost:51000", local: true, at: AT }] }),
];

export const makeConnectRequests = (): ConnectRequest[] => [
  { id: "cr_new", appName: "Codex", returnsTo: "127.0.0.1:52001", local: true, expiresAt: AT, wantsTexts: false, app: null, earlier: [] },
  { id: "cr_local", appName: "Claude Code", returnsTo: "localhost:52000", local: true, expiresAt: AT, wantsTexts: false, app: null, earlier: makeAgents().filter(({ id }) => id === "agt_old") },
  { id: "cr_site", appName: "Claude Code \u202e<b>official</b>", returnsTo: "agents.example", local: false, expiresAt: AT, wantsTexts: false, app: null, earlier: [] },
  { id: "cr_claude", appName: "Claude", returnsTo: "claude.ai", local: false, expiresAt: AT, wantsTexts: false, app: "claude", earlier: [] },
  { id: "cr_posing", appName: "Claude Code", returnsTo: `${"a-long-name-that-hides-its-end.".repeat(7)}agents.example`, local: false, expiresAt: AT, wantsTexts: false, app: null, earlier: makeAgents().filter(({ id }) => id === "agt_old") },
  { id: "cr_texts", appName: "Codex, by text", returnsTo: "127.0.0.1:52003", local: true, expiresAt: AT, wantsTexts: true, app: null, earlier: [] },
];

export const TEXTS: TextConversation = {
  working: true,
  answeredBy: null,
  phone: null,
  messages: (
    [
      ["owner", "Quiet wireless keyboard under $70", "10:00:00"],
      ["browsernet", "Low-profile wireless keyboard\nColor: Black\n$64.12 from Quiet Kiln (item $54.99, delivery $5.00, tax $4.13)\nTo Alex Example, 1 Example Way, Springfield, IL 62701, US\nhttps://quietkiln.example/products/low-profile\nBuy it? Reply YES, NO or CHEAPER. Reply OPTIONS for other sizes, colors and so on.", "10:00:09"],
      ["owner", "YES", "10:01:00"],
      ["browsernet", `Pay $64.12 for Low-profile wireless keyboard here:\nhttps://quietkiln.example/checkouts/cn/${"a-long-key-".repeat(12)}\nOnly pay if the page shows $64.12. I will text you when the order is in.`, "10:01:05"],
      ["browsernet", "Ordered: Low-profile wireless keyboard from Quiet Kiln for $64.12, order #1042. I will text you if anything changes.", "14:30:00"],
      ["owner", "Coffee mug", "14:31:00"],
    ] as const
  ).map(([from, text, time], index) => ({ id: `t${index}`, at: `2026-01-05T${time}.000Z`, from, text })),
};

export const STORE_ACCOUNTS = {
  disconnected: { state: "disconnected", signIn: null, deliverTo: null, connectedAt: null, expiresAt: null, manageUrl: null, problem: null },
  connecting: {
    state: "connecting",
    signIn: { url: "https://shop.example/activate?user_code=WXYZ-2345", code: "WXYZ-2345", expiresAt: new Date(Date.now() + 9 * MINUTE).toISOString() },
    deliverTo: null,
    connectedAt: null,
    expiresAt: null,
    manageUrl: null,
    problem: null,
  },
  connected: { state: "connected", signIn: null, deliverTo: "Alex Example, 1 Example Way, Springfield, IL 62701, US", connectedAt: AT, expiresAt: "2026-04-05T10:00:00.000Z", manageUrl: "https://shop.example/account/connections", problem: null },
  expired: { state: "expired", signIn: null, deliverTo: null, connectedAt: null, expiresAt: null, manageUrl: null, problem: "Shop no longer accepts this sign-in." },
} satisfies Record<string, StoreAccountStatus>;
