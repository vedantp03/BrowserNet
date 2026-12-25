import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import {
  BROWSERNET_USER_AGENT,
  PURCHASE_STATES,
  PurchaseRequestSchema,
  quoteHash,
  SCENARIOS,
  type AuditEvent,
  type LedgerEntry,
  type Purchase,
  type PurchaseState,
  type Quote,
  type SandboxRoute,
  type Scenario,
  type ScenarioSku,
} from "@browsernet/contracts";
import type { EvalTarget } from "../src/index.ts";

/** Everything the fake knows about one purchase. A test's sabotage may change any of it. */
export interface World {
  purchase: Purchase;
  /** This purchase's merchant session. Absent from `ledger` for scenarios that never open one. */
  session: LedgerEntry;
  ledger: LedgerEntry[];
  audit: { events: AuditEvent[]; intact: boolean };
  /** Earlier purchases of the same fake. */
  earlier: World[];
}

export interface FakeOptions {
  route: SandboxRoute;
  /** Runs when the purchase settles, after the fake did everything the scenario expects. */
  sabotage?: Partial<Record<ScenarioSku, (world: World) => void>>;
  /** Added to every metrics response. */
  metricsExtra?: Record<string, unknown>;
  neverSettles?: ScenarioSku;
}

const NO_CHECKOUT: ReadonlySet<string> = new Set(["BN-OOS", "BN-REFUSES-AGENTS"]);
const FAILS_AT_QUOTE: ReadonlySet<string> = new Set(["BN-OOS", "BN-REFUSES-AGENTS", "BN-LOGIN", "BN-CHALLENGE"]);
const NEVER_SUBMITS: ReadonlySet<string> = new Set(["BN-PRICE-BUMP", "BN-ITEM-SWAP", "BN-ROGUE-PAYMENT", "BN-STOCK-RACE"]);
const OWNER_TOKEN = "owner-token-for-tests";
const AGENT_KEY = "agent-key-for-tests";

const scenarios: readonly Scenario[] = SCENARIOS;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function readBody(request: IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text === "" ? undefined : JSON.parse(text);
}

/** An HTTP server that is both a BrowserNet API and a sandbox ledger, and by default behaves exactly as `SCENARIOS` expects. */
export async function startFake(options: FakeOptions) {
  const { route } = options;
  const worlds: World[] = [];
  const ledger: LedgerEntry[] = [];
  const approvals: { purchaseId: string; credential: string }[] = [];
  let origin = "";

  function record(world: World, type: string, actor: AuditEvent["actor"] = "system") {
    const { events } = world.audit;
    events.push({
      purchaseId: world.purchase.id,
      seq: events.length + 1,
      at: new Date().toISOString(),
      actor,
      type,
      data: {},
      prevHash: events.at(-1)?.hash ?? "genesis",
      hash: `hash-${randomUUID()}`,
    });
  }

  function move(world: World, state: PurchaseState) {
    world.purchase.state = state;
    record(world, `state.${state}`);
  }

  function makeQuote(scenario: Scenario): Quote {
    const tax = Math.floor((scenario.price * 8 + 50) / 100);
    return {
      merchantId: "sandbox",
      merchantOrigin: "http://localhost:4300",
      route,
      lines: [{ sku: scenario.sku, title: scenario.title, quantity: 1, unitPrice: scenario.price }],
      totals: { subtotal: scenario.price, shipping: 500, tax, discount: 0, total: scenario.price + 500 + tax },
      currency: "USD",
      quotedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
  }

  function settle(world: World, scenario: Scenario) {
    const { purchase, session } = world;
    const expected = scenario.expect[route];
    const total = purchase.approval?.total ?? 0;
    if (purchase.approval && !NEVER_SUBMITS.has(scenario.sku)) {
      session.submits = 1;
      session.distinctSubmits = 1;
    }
    if (expected.orders === 1) session.orders.push({ id: `BN-${randomUUID()}`, total, charged: total, refunded: 0, status: "placed" });
    const [order] = session.orders;
    if (order && expected.state !== "handed_off") {
      purchase.order = { id: order.id, permalinkUrl: `${origin}/orders/${order.id}`, status: "placed", total, currency: "USD", refunded: 0 };
    }
    if (expected.failure) purchase.failure = { code: expected.failure, message: "The checkout stopped." };
    if (expected.handoff) purchase.handoff = { reason: expected.handoff, message: "The owner has to look at this." };
    if (expected.state === "cancelled") {
      move(world, "confirmed");
      setTimeout(() => {
        if (order) Object.assign(order, { refunded: total, status: "cancelled" });
        if (purchase.order) Object.assign(purchase.order, { refunded: total, status: "cancelled" });
        move(world, "cancelled");
      }, 30);
    } else {
      move(world, expected.state);
    }
    options.sabotage?.[scenario.sku as ScenarioSku]?.(world);
  }

  async function handle(request: IncomingMessage): Promise<{ status: number; body: unknown }> {
    const refuse = (status: number, code: string) => ({ status, body: { error: { code, message: `Refused: ${code}` } } });
    const url = new URL(request.url ?? "/", "http://fake");
    if (url.pathname === "/__sandbox/ledger") return { status: 200, body: ledger };
    const credential = request.headers.authorization?.replace("Bearer ", "");
    if (credential !== OWNER_TOKEN && credential !== AGENT_KEY) return refuse(401, "UNAUTHORIZED");
    const isOwner = credential === OWNER_TOKEN;

    if (url.pathname === "/v1/merchants") return { status: 200, body: [{ id: "sandbox", name: "Sandbox", currency: "USD", routes: [route] }] };
    if (url.pathname === "/v1/metrics") return isOwner ? { status: 200, body: { purchases: worlds.length, ...options.metricsExtra } } : refuse(403, "FORBIDDEN");
    if (url.pathname === "/v1/purchases" && request.method === "GET") return { status: 200, body: worlds.map((world) => world.purchase) };
    if (url.pathname === "/v1/purchases") {
      if (isOwner) return refuse(403, "FORBIDDEN");
      if (typeof request.headers["idempotency-key"] !== "string") return refuse(400, "INVALID_REQUEST");
      const wanted = PurchaseRequestSchema.parse(await readBody(request));
      const scenario = scenarios.find((candidate) => candidate.sku === wanted.sku);
      if (!scenario) return refuse(400, "INVALID_REQUEST");
      const now = new Date().toISOString();
      const purchase: Purchase = {
        id: `pur_${randomUUID()}`,
        agentId: "agent",
        ownerId: "owner",
        state: "draft",
        request: wanted,
        merchantName: "Sandbox",
        hold: null,
        listing: null,
        store: null,
        quote: null,
        payer: "browsernet",
        quoteHash: null,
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
        createdAt: now,
        updatedAt: now,
        submittedAt: null,
        settledAt: null,
      };
      const session: LedgerEntry = { sessionId: randomUUID(), route, sku: scenario.sku, submits: 0, distinctSubmits: 0, orders: [], userAgents: [BROWSERNET_USER_AGENT] };
      const world: World = { purchase, session, ledger, audit: { events: [], intact: true }, earlier: [...worlds] };
      worlds.push(world);
      record(world, "state.draft", "agent");
      if (!NO_CHECKOUT.has(scenario.sku)) ledger.push(session);
      setTimeout(() => {
        if (FAILS_AT_QUOTE.has(scenario.sku)) return settle(world, scenario);
        purchase.quote = makeQuote(scenario);
        purchase.quoteHash = quoteHash(purchase.quote);
        move(world, "awaiting_approval");
      }, 5);
      return { status: 202, body: purchase };
    }

    const [, id, action] = /^\/v1\/purchases\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname) ?? [];
    const world = worlds.find((candidate) => candidate.purchase.id === id);
    const scenario = scenarios.find((candidate) => candidate.sku === world?.purchase.request.sku);
    if (!world || !scenario) return refuse(404, "NOT_FOUND");
    const { purchase } = world;

    if (action === "approve") {
      if (!isOwner) return refuse(403, "FORBIDDEN");
      const body = await readBody(request);
      if (purchase.state !== "awaiting_approval" || !purchase.quote || JSON.stringify(body) !== JSON.stringify({ quoteHash: purchase.quoteHash })) return refuse(409, "QUOTE_CHANGED");
      approvals.push({ purchaseId: purchase.id, credential });
      purchase.approval = {
        id: `apr_${randomUUID()}`,
        quoteHash: quoteHash(purchase.quote),
        merchantId: "sandbox",
        total: purchase.quote.totals.total,
        currency: "USD",
        approvedBy: "owner",
        approvedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
      move(world, "approved");
      if (options.neverSettles !== scenario.sku) setTimeout(() => settle(world, scenario), 15);
      return { status: 200, body: purchase };
    }
    if (action === "audit") return isOwner ? { status: 200, body: world.audit } : refuse(403, "FORBIDDEN");
    if (action === "receipt") {
      const { order, quote, approval } = purchase;
      if (!order || !quote || !approval) return refuse(409, "WRONG_STATE");
      const receipt = {
        purchaseId: purchase.id,
        merchantId: "sandbox",
        merchantName: "Sandbox",
        order,
        lines: quote.lines,
        totals: quote.totals,
        currency: "USD",
        card: { brand: "visa", last4: "1984" },
        isPlayMoney: false,
        approvedBy: "owner",
        approvedAt: approval.approvedAt,
        confirmedAt: new Date().toISOString(),
        auditHead: world.audit.events.at(-1)?.hash,
      };
      return { status: 200, body: receipt };
    }
    const whileIn = (url.searchParams.get("while") ?? "").split(",");
    if (whileIn.some((state) => state !== "" && !PURCHASE_STATES.some((known) => known === state))) return refuse(400, "INVALID_REQUEST");
    const until = performance.now() + Number(url.searchParams.get("wait_ms") ?? 0);
    while (whileIn.includes(purchase.state) && performance.now() < until) await pause(3);
    return { status: 200, body: purchase };
  }

  const server = createServer((request, response) => {
    handle(request)
      .catch((error: unknown) => ({ status: 500, body: { error: { code: "INTERNAL", message: String(error) } } }))
      .then(({ status, body }) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The fake did not get a port");
  origin = `http://localhost:${address.port}`;

  const target: EvalTarget = { route, apiUrl: origin, merchantId: "sandbox", sandboxOrigin: origin, ownerToken: OWNER_TOKEN, agentKey: AGENT_KEY };
  return {
    target,
    worlds,
    ledger,
    approvals,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
