import { type Actor, type Buyer, CatalogError, type Failure, type InspectResult, type Merchant, type Offer, type Order, type Product, type ProductCatalog, type Purchase, type Quote, type RouteAdapter, type WalletAdapter } from "@browsernet/contracts";
import { createPurchaseService, openPgliteStore, type Store } from "@browsernet/core";
import { expect, onTestFinished, vi } from "vitest";
import { openTextShopper, type TextShopperOptions } from "../src/index.ts";

export const OWNER: Actor = { kind: "owner", id: "owner" };
export const CLAUDE: Actor = { kind: "agent", id: "agent-claude" };
export const MERCHANT: Merchant = { id: "keys.myshopify.com", name: "Keys & Co", origin: "https://keys.myshopify.com", paymentOrigins: [], routes: ["shop"], currency: "USD", mode: "live", payer: "owner" };
const BUYER: Buyer = { email: "test@example.com", firstName: "Test", lastName: "Owner", address: { line1: "1 Test St", city: "Test", region: "CA", postalCode: "94107", country: "US" } };
export const PAY = "https://shop.app/checkouts/secret-key";
const refuse = () => Promise.reject(new Error("not here"));
const NO_WALLET: WalletAdapter = { kind: "none", requestSpend: refuse, getSpend: refuse, credential: refuse, cancel: async () => undefined };

export const offer = (sku: string, price: number, changes: Partial<Offer> = {}): Offer => ({ merchantId: MERCHANT.id, merchantName: MERCHANT.name, sku, options: [], price, currency: "USD", available: true, condition: "new", url: null, imageUrl: null, ...changes });
export const product = (id: string, price: number, changes: Partial<Product> = {}): Product => ({ id, title: `Keyboard ${id}`, description: "", rating: null, choices: [], offers: [offer(id, price)], ...changes });

export class World {
  now = Date.now();
  products: Product[] = [product("one", 5_000), product("two", 6_000), product("three", 6_500)];
  failures = new Map<string, Failure>();
  searches: unknown[] = [];
  order: Order | null = null;
  liveTotalOff = 0;
  /** Holds back every price until it is resolved. */
  gate: Promise<void> = Promise.resolve();
  /** Searches then only end when they are called off. */
  isStuck = false;
  memory: unknown = null;

  readonly catalog: ProductCatalog = {
    search: async (input, signal) => {
      this.searches.push(input);
      if (this.isStuck) await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
      const { maxPrice = Infinity } = input;
      return { products: this.products.filter(({ offers }) => offers.every(({ price }) => price <= maxPrice)), nextCursor: null, notices: [] };
    },
    lookup: async ({ productId, options = [] }) => {
      const found = this.products.find(({ id }) => id === productId);
      if (found === undefined) throw new CatalogError("NOT_FOUND", "There is no such product.");
      return { ...found, offers: found.offers.filter((one) => options.every(({ name, label }) => one.options.some((option) => option.name === name && option.label === label))) };
    },
  };

  #quote(sku: string): Quote {
    const price = this.products.flatMap(({ offers }) => offers).find((one) => one.sku === sku)?.price ?? 4_000;
    const at = new Date().toISOString();
    return {
      merchantId: MERCHANT.id,
      merchantOrigin: MERCHANT.origin,
      route: "shop",
      lines: [{ sku, title: `Keyboard ${sku}`, quantity: 1, unitPrice: price }],
      totals: { subtotal: price, shipping: 500, tax: 100, discount: 0, total: price + 600 },
      currency: "USD",
      quotedAt: at,
      expiresAt: new Date(Date.now() + this.quoteMs).toISOString(),
    };
  }
  quoteMs = 3_600_000;

  readonly route: RouteAdapter = {
    route: "shop",
    quote: async ({ request: { sku } }) => {
      await this.gate;
      const failure = this.failures.get(sku);
      if (failure !== undefined) return { kind: "failed", failure };
      return { kind: "quoted", quote: this.#quote(sku), routeState: {}, review: { summary: null, charges: [], shipTo: "Sam Lee, 1 Example Way", delivery: null, notices: ["Final sale. See https://evil.example/now"], policies: [], productUrl: "https://keys.example/one" } };
    },
    execute: async (_ctx, quote, _state, hooks) => {
      const total = quote.totals.total + this.liveTotalOff;
      await hooks.confirmHandoff(
        { merchantOrigin: MERCHANT.origin, paymentOrigin: MERCHANT.origin, lines: quote.lines, totals: { ...quote.totals, shipping: quote.totals.shipping + this.liveTotalOff, total }, currency: "USD" },
        { review: { summary: null, charges: [], shipTo: "Sam Lee, 1 Example Way", delivery: null, notices: ["Final sale. See https://evil.example/now"], policies: [], productUrl: "https://keys.example/one" }, cautions: [] },
      );
      return { kind: "handoff", handoff: { reason: "OWNER_PAYMENT", message: "Pay at the store.", continueUrl: PAY } };
    },
    inspect: async (): Promise<InspectResult> => (this.order === null ? { kind: "none", conclusive: false, detail: "not yet" } : { kind: "order", order: this.order }),
  };
}


export async function open(world = new World(), options: { store?: Store; service?: ReturnType<typeof createPurchaseService> } & Partial<TextShopperOptions> = {}) {
  const store = options.store ?? (await openPgliteStore());
  const service =
    options.service ??
    createPurchaseService({
      store,
      merchants: [MERCHANT],
      routes: { shop: world.route },
      wallet: NO_WALLET,
      owner: { id: "owner", buyer: BUYER },
      policy: { perPurchaseCap: 50_000, dailyCap: 200_000, currency: "USD", allowedMerchants: [MERCHANT.id] },
      timing: { reconcileInitialMs: 10, reconcileMaxMs: 20, orderWatchIntervalMs: 20, orderWatchMaxIntervalMs: 20 },
    });
  await service.start();
  const errors: unknown[] = [];
  const start = () =>
    openTextShopper({
      service,
      catalog: world.catalog,
      owner: OWNER,
      limit: { perPurchase: 50_000, currency: "USD" },
      agentName: (id) => (id === CLAUDE.id ? "Claude" : id),
      store: { load: async () => structuredClone(world.memory), save: async (value) => void (world.memory = JSON.parse(JSON.stringify(value))) },
      clock: () => world.now,
      report: (context, error) => errors.push(context, error),
      ...options,
    });
  let shopper = await start();
  onTestFinished(async () => {
    await shopper.close();
    await service.stop();
    if (options.store === undefined) await store.close();
    expect(errors).toEqual([]);
  });

  const heard = (): string[] => shopper.conversation().messages.filter(({ from }) => from === "browsernet").map(({ text }) => text);
  const quiet = () => vi.waitFor(() => expect(shopper.conversation().working).toBe(false), { timeout: 10_000, interval: 5 });
  /** Sends a text once the owner has had time to read, and gives what comes back. */
  async function text(message: string, { hurried = false } = {}): Promise<string[]> {
    await quiet();
    if (!hurried) world.now += 10_000;
    const before = heard().length;
    await shopper.receive(message);
    await quiet();
    return heard().slice(before);
  }
  const hears = (pattern: RegExp) => vi.waitFor(() => expect(heard().filter((line) => pattern.test(line))).toHaveLength(1), { timeout: 10_000, interval: 5 });
  const purchases = (): Promise<Purchase[]> => service.listPurchases(OWNER, { limit: 100 });
  let asked = 0;
  async function claudeAsks(sku: string): Promise<Purchase> {
    const { id } = await service.requestPurchase(CLAUDE, { merchantId: MERCHANT.id, sku, quantity: 1, maxTotal: 50_000, reason: "You asked" }, `claude-${(asked += 1)}`);
    return service.waitForChange(OWNER, id, ["draft", "quoted"], 10_000);
  }
  async function restart(): Promise<void> {
    await shopper.close();
    shopper = await start();
  }
  return { world, service, shopper: () => shopper, text, heard, hears, quiet, purchases, claudeAsks, restart, close: () => shopper.close(), receive: (message: string) => shopper.receive(message), conversation: () => shopper.conversation() };
}

export const order = (changes: Partial<Order> = {}): Order => ({ id: "gid://shopify/Order/1", label: "#1042", permalinkUrl: "https://keys.example/orders/1", status: "placed", total: 6_600, currency: "USD", refunded: 0, ...changes });
