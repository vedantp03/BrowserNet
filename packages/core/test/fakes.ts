import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCredentialHandle,
  isSettled,
  PURCHASE_STATES,
  Secret,
  type Actor,
  type AuditEvent,
  type Buyer,
  type ExecuteHooks,
  type ExecuteResult,
  type InspectResult,
  type Line,
  type Merchant,
  type ObservedCheckout,
  type Order,
  type Purchase,
  type PurchaseRequest,
  type PurchaseService,
  type PurchaseState,
  type Quote,
  type QuoteResult,
  type RouteAdapter,
  type RouteContext,
  type RouteKind,
  type RouteState,
  type Spend,
  type SpendRequest,
  type SpendStatus,
  type StoreAccount,
  type StoreAccountEvent,
  type StoreAccountStatus,
  type Totals,
  type WalletAdapter,
} from "@browsernet/contracts";
import { PGlite } from "@electric-sql/pglite";
import { createPurchaseService, type OwnerPolicy, type Store, type Timing } from "../src/index.ts";
import { pgliteDatabase } from "../src/database.ts";
import { openStore } from "../src/store.ts";

export const CARD_NUMBER = "4000009990001984";
export const CARD_CVC = "739";

export const owner: Actor = { kind: "owner", id: "owner-1" };
export const agent: Actor = { kind: "agent", id: "agent-1" };
export const otherAgent: Actor = { kind: "agent", id: "agent-2" };

export const merchant: Merchant = {
  id: "sandbox",
  name: "Sandbox Shop",
  origin: "http://localhost:4300",
  paymentOrigins: ["http://localhost:4301"],
  routes: ["ucp", "browser"],
  browserProfile: "sandbox-store",
  currency: "USD",
  mode: "test",
  payer: "browsernet",
};

const buyer: Buyer = {
  email: "sam@example.com",
  firstName: "Sam",
  lastName: "Doe",
  address: { line1: "1 Main St", city: "Springfield", region: "IL", postalCode: "62701", country: "US" },
};

export const request: PurchaseRequest = { merchantId: "sandbox", sku: "BN-OK", quantity: 1, maxTotal: 10_000, reason: "The owner asked for it" };
export const lines: Line[] = [{ sku: "BN-OK", title: "Ceramic pour-over set", quantity: 1, unitPrice: 4200 }];
export const totals: Totals = { subtotal: 4200, shipping: 500, tax: 336, discount: 0, total: 5036 };

export function quoteFor(ctx: RouteContext, route: RouteKind = "ucp"): Quote {
  const now = Date.now();
  return {
    merchantId: ctx.merchant.id,
    merchantOrigin: ctx.merchant.origin,
    route,
    lines: structuredClone(lines),
    totals: { ...totals },
    currency: "USD",
    quotedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60 * 60_000).toISOString(),
  };
}

export function observedCheckout(changes: Partial<ObservedCheckout> = {}): ObservedCheckout {
  return { merchantOrigin: merchant.origin, paymentOrigin: "http://localhost:4301", lines: structuredClone(lines), totals: { ...totals }, currency: "USD", ...changes };
}

export function orderFor(changes: Partial<Order> = {}): Order {
  return { id: "ORDER-A", permalinkUrl: `${merchant.origin}/orders/ORDER-A`, status: "placed", total: totals.total, currency: "USD", refunded: 0, ...changes };
}

export type Execute = (ctx: RouteContext, hooks: ExecuteHooks, tools: { submit(): void; routeState: RouteState; quote: Quote }) => Promise<ExecuteResult>;

/** Goes through both hooks and submits. What comes back is up to the script. */
export function submitting(finish: (ctx: RouteContext) => Promise<ExecuteResult> | ExecuteResult): Execute {
  return async (ctx, hooks, { submit, routeState }) => {
    const credential = await hooks.authorizePayment(observedCheckout());
    await credential.use(async () => undefined);
    await hooks.commitSubmit(observedCheckout(), { ...routeState, attempt: "a" });
    submit();
    return finish(ctx);
  };
}

export const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

export interface Script {
  quote?: (ctx: RouteContext) => Promise<QuoteResult> | QuoteResult;
  execute?: Execute;
  inspect?: (ctx: RouteContext, routeState: RouteState) => Promise<InspectResult> | InspectResult;
}

/** A route that does what its script says and counts what it did, per purchase. */
export class FakeRoute implements RouteAdapter {
  readonly route: RouteKind;
  readonly quotes: string[] = [];
  readonly executes: string[] = [];
  readonly submits: string[] = [];
  readonly inspects: { purchaseId: string; routeState: RouteState }[] = [];
  script: Script;

  constructor(script: Script = {}, route: RouteKind = "ucp") {
    this.script = script;
    this.route = route;
  }

  async quote(ctx: RouteContext): Promise<QuoteResult> {
    this.quotes.push(ctx.purchaseId);
    return this.script.quote?.(ctx) ?? { kind: "quoted", quote: quoteFor(ctx, this.route), routeState: { sessionId: "sess_1" } };
  }

  async execute(ctx: RouteContext, quote: Quote, routeState: RouteState, hooks: ExecuteHooks): Promise<ExecuteResult> {
    this.executes.push(ctx.purchaseId);
    const run = this.script.execute ?? submitting(() => ({ kind: "confirmed", order: orderFor() }));
    return run(ctx, hooks, { submit: () => void this.submits.push(ctx.purchaseId), routeState, quote });
  }

  async inspect(ctx: RouteContext, routeState: RouteState): Promise<InspectResult> {
    this.inspects.push({ purchaseId: ctx.purchaseId, routeState });
    return this.script.inspect?.(ctx, routeState) ?? { kind: "order", order: orderFor() };
  }
}

export class FakeWallet implements WalletAdapter {
  readonly kind = "sandbox";
  readonly spends = new Map<string, Spend>();
  readonly requests: SpendRequest[] = [];
  readonly cancelled: string[] = [];
  readonly credentials: string[] = [];
  /** Status that new spends start in. */
  initial: SpendStatus = "approved";
  before: { requestSpend?: () => Promise<void> | void; getSpend?: () => Promise<void> | void; credential?: () => Promise<void> | void; cancel?: () => Promise<void> | void } = {};
  #ids = new Map<string, string>();

  async requestSpend(spend: SpendRequest): Promise<Spend> {
    this.requests.push(spend);
    await this.before.requestSpend?.();
    const id = this.#ids.get(spend.idempotencyKey) ?? `spend_${spend.idempotencyKey}`;
    this.#ids.set(spend.idempotencyKey, id);
    const existing = this.spends.get(id);
    if (existing) return { ...existing };
    const created: Spend = {
      id,
      status: this.initial,
      approvalUrl: this.initial === "pending" ? "https://wallet.example.com/approve/abc" : null,
      amount: spend.totals.total,
      maxCharge: spend.totals.total,
      currency: spend.currency,
      expiresAt: null,
    };
    this.spends.set(id, created);
    return { ...created };
  }

  async getSpend(id: string): Promise<Spend> {
    await this.before.getSpend?.();
    const spend = this.spends.get(id);
    if (!spend) throw new Error("no such spend");
    return { ...spend };
  }

  setAll(status: SpendStatus): void {
    for (const spend of this.spends.values()) spend.status = status;
  }

  async credential(id: string) {
    this.credentials.push(id);
    await this.before.credential?.();
    return createCredentialHandle({ brand: "visa", last4: "1984" }, async () => ({
      number: new Secret(CARD_NUMBER),
      cvc: new Secret(CARD_CVC),
      expMonth: 12,
      expYear: 2030,
      name: "Sam Doe",
      postalCode: "62701",
    }));
  }

  async cancel(id: string): Promise<void> {
    await this.before.cancel?.();
    this.cancelled.push(id);
    const spend = this.spends.get(id);
    if (spend) spend.status = "cancelled";
  }
}

/** Stands in for the owner's account with the platform. */
export class FakeAccount implements Pick<StoreAccount, "status" | "onChange"> {
  connectedAt: string | null = null;
  readonly #listeners = new Set<(event: StoreAccountEvent) => void>();

  get followers(): number {
    return this.#listeners.size;
  }

  async status(): Promise<StoreAccountStatus> {
    return { state: this.connectedAt === null ? "disconnected" : "connected", signIn: null, connectedAt: this.connectedAt, expiresAt: null, deliverTo: null, manageUrl: null, problem: null };
  }

  connect(): void {
    this.connectedAt = new Date(Date.now() + 1).toISOString();
    for (const listener of this.#listeners) listener("connected");
  }

  onChange(listener: (event: StoreAccountEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }
}

export const fastTiming: Partial<Timing> = {
  quoteTimeoutMs: 5_000,
  executeTimeoutMs: 5_000,
  walletPollMs: 5,
  walletTimeoutMs: 5_000,
  reconcileInitialMs: 2,
  reconcileMaxMs: 10,
  reconcileDeadlineMs: 5_000,
  orderWatchIntervalMs: 10,
  orderWatchMaxIntervalMs: 20,
  orderWatchForMs: 60_000,
};

export const defaultPolicy: OwnerPolicy = { perPurchaseCap: 50_000, dailyCap: 1_000_000, currency: "USD", allowedMerchants: ["sandbox"] };

export interface Harness {
  service: PurchaseService;
  store: Store;
  route: FakeRoute;
  wallet: FakeWallet;
}

export interface HarnessOptions {
  account?: FakeAccount;
  script?: Script;
  route?: FakeRoute;
  routes?: Partial<Record<RouteKind, RouteAdapter>>;
  wallet?: FakeWallet;
  store?: Store;
  policy?: Partial<OwnerPolicy>;
  timing?: Partial<Timing>;
  clock?: () => Date;
  merchants?: Merchant[];
  findMerchant?: (id: string) => Merchant | null;
  /** For tests that let the service die instead of stopping it. */
  neverStopped?: boolean;
}

const cleanups: (() => Promise<unknown>)[] = [];

/** Call from afterEach. Runs newest first, so that services stop before their stores close. */
export async function cleanUp(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

export function onCleanUp(cleanup: () => Promise<unknown>): void {
  cleanups.push(cleanup);
}

const idleDatabases: PGlite[] = [];

/** An empty in-memory store. Booting PGlite takes about a second, so databases are wiped and used again. */
export async function memoryStore(): Promise<Store> {
  const db = idleDatabases.pop() ?? (await PGlite.create());
  await db.exec("DROP TABLE IF EXISTS audit_events, purchases");
  const store = await openStore({ ...pgliteDatabase(db), close: async () => undefined });
  onCleanUp(async () => {
    await store.close();
    idleDatabases.push(db);
  });
  return store;
}

export async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "browsernet-core-"));
  onCleanUp(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const store = options.store ?? (await memoryStore());
  const route = options.route ?? new FakeRoute(options.script);
  const wallet = options.wallet ?? new FakeWallet();
  const service = createPurchaseService({
    store,
    merchants: options.merchants ?? [merchant],
    ...(options.findMerchant ? { findMerchant: options.findMerchant } : {}),
    routes: options.routes ?? { ucp: route },
    wallet,
    ...(options.account ? { account: options.account } : {}),
    owner: { id: owner.id, buyer },
    policy: { ...defaultPolicy, ...options.policy },
    timing: { ...fastTiming, ...options.timing },
    ...(options.clock ? { clock: options.clock } : {}),
  });
  await service.start();
  if (!options.neverStopped) onCleanUp(() => service.stop());
  return { service, store, route, wallet };
}

let keys = 0;

export async function ask(service: PurchaseService, changes: Partial<PurchaseRequest> = {}, actor: Actor = agent): Promise<Purchase> {
  keys += 1;
  return service.requestPurchase(actor, { ...request, ...changes }, `key-${keys}`);
}

/** Waits until the purchase is in one of the states, and fails with its real state if it never gets there. */
export async function reach(service: PurchaseService, id: string, ...states: PurchaseState[]): Promise<Purchase> {
  const purchase = await service.waitForChange(owner, id, PURCHASE_STATES.filter((state) => !states.includes(state)), 15_000);
  if (!states.includes(purchase.state)) throw new Error(`expected ${states.join(" or ")}, got ${purchase.state}: ${JSON.stringify(purchase.failure)}`);
  return purchase;
}

export async function askAndQuote(service: PurchaseService, changes: Partial<PurchaseRequest> = {}): Promise<Purchase & { quoteHash: string }> {
  const { id } = await ask(service, changes);
  const purchase = await reach(service, id, "awaiting_approval");
  if (purchase.quoteHash === null) throw new Error("no quote hash");
  return { ...purchase, quoteHash: purchase.quoteHash };
}

export async function askAndApprove(service: PurchaseService, changes: Partial<PurchaseRequest> = {}): Promise<Purchase> {
  const { id, quoteHash } = await askAndQuote(service, changes);
  return service.approve(owner, id, quoteHash);
}

/** Runs a purchase from request to a settled state. */
export async function buy(service: PurchaseService): Promise<Purchase> {
  const { id } = await askAndApprove(service);
  return reach(service, id, ...PURCHASE_STATES.filter(isSettled));
}

export async function auditOf(service: PurchaseService, id: string): Promise<{ events: AuditEvent[]; types: string[]; intact: boolean }> {
  const { events, intact } = await service.audit(owner, id);
  return { events, intact, types: events.map((event) => event.type) };
}

export async function eventually(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
}

export function gate(): { open: () => void; opened: Promise<void> } {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** The store with some methods replaced, to fail or to pause at an exact point. */
export function interceptStore(store: Store, overrides: Partial<Store>): Store {
  return new Proxy(store, {
    get(target, property) {
      const override: unknown = Reflect.get(overrides, property);
      if (override !== undefined) return override;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
