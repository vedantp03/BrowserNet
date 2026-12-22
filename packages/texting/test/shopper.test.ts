import { type Actor, type Buyer, CatalogError, type Failure, type InspectResult, type Merchant, type Offer, type Order, type Product, type ProductCatalog, type Purchase, type Quote, type RouteAdapter, type WalletAdapter } from "@browsernet/contracts";
import { createPurchaseService, openPgliteStore, type Store } from "@browsernet/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { openTextShopper, type TextShopperOptions } from "../src/index.ts";

const OWNER: Actor = { kind: "owner", id: "owner" };
const CLAUDE: Actor = { kind: "agent", id: "agent-claude" };
const MERCHANT: Merchant = { id: "keys.myshopify.com", name: "Keys & Co", origin: "https://keys.myshopify.com", paymentOrigins: [], routes: ["shop"], currency: "USD", mode: "live", payer: "owner" };
const BUYER: Buyer = { email: "test@example.com", firstName: "Test", lastName: "Owner", address: { line1: "1 Test St", city: "Test", region: "CA", postalCode: "94107", country: "US" } };
const PAY = "https://shop.app/checkouts/secret-key";
const refuse = () => Promise.reject(new Error("not here"));
const NO_WALLET: WalletAdapter = { kind: "none", requestSpend: refuse, getSpend: refuse, credential: refuse, cancel: async () => undefined };

const offer = (sku: string, price: number, changes: Partial<Offer> = {}): Offer => ({ merchantId: MERCHANT.id, merchantName: MERCHANT.name, sku, options: [], price, currency: "USD", available: true, condition: "new", url: null, imageUrl: null, ...changes });
const product = (id: string, price: number, changes: Partial<Product> = {}): Product => ({ id, title: `Keyboard ${id}`, description: "", rating: null, choices: [], offers: [offer(id, price)], ...changes });

class World {
  now = Date.now();
  products: Product[] = [product("one", 5_000), product("two", 6_000), product("three", 6_500)];
  failures = new Map<string, Failure>();
  searches: unknown[] = [];
  order: Order | null = null;
  liveTotalOff = 0;
  /** Holds back every price until it is resolved. */
  gate: Promise<void> = Promise.resolve();
  memory: unknown = null;

  readonly catalog: ProductCatalog = {
    search: async (input) => {
      this.searches.push(input);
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


async function open(world = new World(), options: { store?: Store; service?: ReturnType<typeof createPurchaseService> } & Partial<TextShopperOptions> = {}) {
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
  return { world, service, text, heard, hears, quiet, purchases, claudeAsks, restart, close: () => shopper.close(), receive: (message: string) => shopper.receive(message), conversation: () => shopper.conversation() };
}

const order = (changes: Partial<Order> = {}): Order => ({ id: "gid://shopify/Order/1", label: "#1042", permalinkUrl: "https://keys.example/orders/1", status: "placed", total: 6_600, currency: "USD", refunded: 0, ...changes });

describe("shopping by text", () => {
  it("goes from a search over a no and a yes to an order, and follows it", async () => {
    const { world, text, heard, hears, purchases } = await open();
    const [first] = await text("wireless keyboard under $70");
    expect(world.searches).toEqual([{ query: "wireless keyboard", maxPrice: 7_000, limit: 10 }]);
    expect(first).toBe(
      ["Keyboard one", "$56.00 from Keys & Co (item $50.00, delivery $5.00, tax $1.00)", "To Sam Lee, 1 Example Way", "The store says: Final sale. See", "https://keys.example/one", "Buy it? Reply YES, NO or CHEAPER."].join("\n"),
    );
    expect(await text("NO")).toEqual([expect.stringContaining("Keyboard two\n$66.00")]);
    expect((await purchases()).filter(({ approval }) => approval !== null)).toEqual([]);

    await text("yes");
    await hears(/Pay \$66\.00/);
    expect(heard().at(-1)).toContain(`\n${PAY}\nOnly pay if the page shows $66.00.`);
    const bought = (await purchases()).find(({ approval }) => approval !== null);
    expect(bought).toMatchObject({ state: "handed_off", request: { sku: "two" }, approval: { total: 6_600, approvedBy: "owner" } });

    world.order = order();
    await hears(/^Ordered: Keyboard two from Keys & Co for \$66\.00, order #1042\. I will/);
    world.order = order({ shipment: { status: "shipped", carrier: "UPS", trackingUrl: "https://ups.example/1" } });
    await hears(/is on its way \(UPS\)\.\nhttps:\/\/ups\.example\/1/);
    world.order = order({ status: "cancelled", cancelReason: "Out of stock", refunded: 0 });
    await hears(/cancelled your order #1042 for Keyboard two\. Its reason: Out of stock\. I see no refund yet/);
    // Everything is told exactly once, however often the store is asked.
    expect(heard().filter((line) => line.startsWith("Ordered"))).toHaveLength(1);
  });

  it("looks for the same thing at a lower price when it is too dear", async () => {
    const { world, text, purchases } = await open();
    world.products = [product("one", 5_000), product("almost", 4_800), product("less", 3_000)];
    await text("coffee mug");
    expect(await text("cheaper please")).toEqual([expect.stringContaining("Keyboard less\n$36.00")]);
    expect(world.searches.at(-1)).toEqual({ query: "coffee mug", maxPrice: 4_000, limit: 10 });
    expect((await purchases()).map(({ request: { sku }, state }) => [sku, state])).toEqual(expect.arrayContaining([["one", "abandoned"], ["less", "awaiting_approval"]]));
    // More about it does not undo the wish for a lower price.
    expect(await text("in blue")).toEqual([expect.stringContaining('I found nothing for "coffee mug in blue"')]);
    expect(world.searches.at(-1)).toEqual({ query: "coffee mug in blue", maxPrice: 4_000, limit: 10 });
  });

  it("makes up for delivery when that took the item over the limit", async () => {
    const { world, text } = await open();
    world.products = [product("one", 2_400), product("two", 1_850)];
    await text("mug under $25");
    await text("too expensive");
    // $30.00 with delivery is $5.00 over, which is more than the fifth that cheaper means otherwise.
    expect(world.searches.at(-1)).toEqual({ query: "mug", maxPrice: 1_900, limit: 10 });
  });

  it("keeps the shown item on offer when nothing cheaper is found", async () => {
    const { text, hears } = await open();
    await text("keyboard");
    expect(await text("cheaper")).toEqual([expect.stringContaining("I found nothing cheaper")]);
    expect(await text("when does it arrive?")).toEqual([expect.stringContaining("I cannot answer questions")]);
    await text("yes");
    await hears(/Pay \$56\.00 for Keyboard one/);
  });

  it("takes new limits and more words for the same search, and shows nothing twice", async () => {
    const { world, text } = await open();
    await text("keyboard under $70");
    expect(await text("under $62")).toEqual([expect.stringContaining("Keyboard two")]);
    expect(world.searches.at(-1)).toEqual({ query: "keyboard", maxPrice: 6_200, limit: 10 });
    world.products.push(product("four", 6_100));
    expect(await text("a quieter one")).toEqual([expect.stringContaining("Keyboard four")]);
    expect(world.searches.at(-1)).toEqual({ query: "quieter keyboard", maxPrice: 6_200, limit: 10 });
  });

  it("says when delivery takes it over the wanted price", async () => {
    const { text } = await open();
    await text("keyboard under $62");
    expect((await text("no"))[0]).toContain("With delivery and tax, that is over your $62.00.");
  });

  it("ends when nothing is left, and says when there was nothing", async () => {
    const { world, text, purchases } = await open();
    world.products = [product("one", 5_000)];
    await text("keyboard");
    expect(await text("no")).toEqual([expect.stringContaining('nothing more for "keyboard"')]);
    expect(await text("yes")).toEqual([expect.stringContaining("nothing to answer")]);
    world.products = [];
    expect(await text("blue keyboard")).toEqual([expect.stringContaining("I found nothing")]);
    expect((await purchases()).every(({ state }) => state === "abandoned")).toBe(true);
  });

  it("passes over items without a price, but not without end", async () => {
    const { world, text } = await open();
    world.failures.set("one", { code: "OUT_OF_STOCK", message: "Gone." });
    expect(await text("keyboard")).toEqual([expect.stringContaining("Keyboard two")]);
    await text("done");
    world.products = Array.from({ length: 9 }, (_, i) => product(`bad-${i}`, 5_000));
    for (const { id } of world.products) world.failures.set(id, { code: "MERCHANT_ERROR", message: "No." });
    const before = world.searches.length;
    expect(await text("keyboard")).toEqual([expect.stringContaining("could not get a final price")]);
    expect(world.searches.length).toBe(before + 1);
  });

  it("stops at once when the owner's account is the problem", async () => {
    const { world, text, purchases } = await open();
    for (const id of ["one", "two", "three"]) world.failures.set(id, { code: "ACCOUNT_NOT_READY", message: "Connect your Shop account in the BrowserNet console." });
    expect(await text("keyboard")).toEqual(["Connect your Shop account in the BrowserNet console."]);
    expect(await purchases()).toHaveLength(1);
  });

  it("answers a catalog that does not", async () => {
    const world = new World();
    const { text } = await open(world, { catalog: { ...world.catalog, search: () => Promise.reject(new CatalogError("UNAVAILABLE", "Shop's catalog did not answer. Try again in a moment.")) } });
    expect(await text("keyboard")).toEqual(["Shop's catalog did not answer. Try again in a moment."]);
  });

  it("shows other sizes and colors, and offers the one that is asked for", async () => {
    const { world, text, purchases } = await open();
    const variant = (sku: string, color: string, size: string, available = true) => offer(sku, 5_000, { available, options: [{ name: "Color", label: color }, { name: "Size", label: size }] });
    world.products = [
      product("shoe", 5_000, {
        choices: [
          { name: "Color", values: [{ label: "Black", available: true }, { label: "Red", available: true }] },
          { name: "Size", values: [{ label: "10", available: true }, { label: "11", available: false }] },
        ],
        offers: [variant("b10", "Black", "10"), variant("r10", "Red", "10"), variant("b11", "Black", "11", false)],
      }),
    ];
    const [question] = await text("shoes");
    expect(question).toContain("Color: Black, Size: 10");
    expect(question).toContain("Reply OPTIONS");
    expect(await text("options")).toEqual(["Color: Black, Red\nSize: 10, 11 (sold out)\nReply with what you want, such as: Black"]);
    expect(await text("size 11")).toEqual([expect.stringContaining("Color Black, Size 11 is not available")]);
    expect((await text("red"))[0]).toContain("Color: Red, Size: 10");
    await text("yes");
    expect((await purchases()).filter(({ approval }) => approval !== null).map(({ request }) => request.sku)).toEqual(["r10"]);
  });

  it("says so when the store changed the price after the yes, and gives no link", async () => {
    const { world, text, heard, hears } = await open();
    await text("keyboard");
    world.liveTotalOff = 900;
    await text("yes");
    await hears(/^Nothing was bought\. Keyboard one/);
    expect(heard().join()).not.toContain(PAY);
  });
});

describe("what a yes covers", () => {
  it("is never more than the one offer in the last question", async () => {
    const { text, purchases } = await open();
    await text("keyboard");
    expect(await text("yes but only if it is quiet")).toEqual([expect.stringContaining("only understand plain answers")]);
    expect(await text("ok")).toEqual([expect.stringContaining("only understand plain answers")]);
    expect((await purchases()).filter(({ approval }) => approval !== null)).toEqual([]);
    await text("yes");
    await text("yes");
    expect((await purchases()).filter(({ approval }) => approval !== null)).toHaveLength(1);
  });

  it("does not pass from one question to the next when it is sent twice", async () => {
    const { text, claudeAsks, purchases, heard, hears } = await open();
    const waiting = await claudeAsks("cable");
    await hears(/^Claude wants to buy this for you:\nKeyboard cable/);
    await text("keyboard");
    await text("yes");
    // The search is over, so the agent's request comes back at once, and the second tap lands on it.
    expect(heard().filter((line) => line.startsWith("Claude wants"))).toHaveLength(2);
    expect(await text("yes", { hurried: true })).toEqual([expect.stringContaining("reply YES again to buy Keyboard cable for $46.00")]);
    expect((await purchases()).find(({ id }) => id === waiting.id)?.approval).toBeNull();
    await text("yes", { hurried: true });
    expect((await purchases()).find(({ id }) => id === waiting.id)?.approval).not.toBeNull();
  });

  it("is taken at once for a search that followed no open offer, and asked for again when one was open", async () => {
    const { text, purchases } = await open();
    await text("keyboard");
    await text("yes");
    await text("quiet keyboard", { hurried: true });
    await text("yes", { hurried: true });
    expect((await purchases()).filter(({ approval }) => approval !== null)).toHaveLength(2);
    await text("mug");
    await text("other mug", { hurried: true });
    expect(await text("yes", { hurried: true })).toEqual([expect.stringContaining("reply YES again")]);
  });

  it("is not kept for an offer that comes later", async () => {
    const { world, receive, quiet, purchases, heard } = await open();
    let release = (): void => undefined;
    world.gate = new Promise((resolve) => (release = resolve));
    await receive("keyboard");
    await receive("yes");
    await vi.waitFor(() => expect(heard().at(-1)).toContain("still getting a price"));
    release();
    await quiet();
    expect((await purchases()).map(({ state }) => state)).toEqual(["awaiting_approval"]);
  });

  it("ends with the offer", async () => {
    const world = new World();
    world.quoteMs = 1_500;
    const { text, hears, purchases } = await open(world);
    await text("keyboard");
    await hears(/Time ran out/);
    expect(await text("yes")).toEqual([expect.stringContaining("nothing to answer")]);
    expect((await purchases()).map(({ state }) => state)).toEqual(["failed"]);
  });

  it("cannot come from an agent", async () => {
    const { service, claudeAsks } = await open();
    const { id, quoteHash } = await claudeAsks("cable");
    await expect(service.approve(CLAUDE, id, quoteHash ?? "")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(() => service.onChange(CLAUDE, () => undefined)).toThrow();
  });
});

describe("agents that ask", () => {
  it("asks about them one at a time, and turns down only the one that got the no", async () => {
    const { claudeAsks, hears, heard, text, service } = await open();
    const [first, second] = [await claudeAsks("cable"), await claudeAsks("stand")];
    await hears(/Keyboard cable/);
    expect(heard().join()).not.toContain("Keyboard stand");
    expect(await text("no")).toEqual(["OK, I turned it down.", expect.stringContaining("Keyboard stand")]);
    expect((await service.getPurchase(OWNER, first.id)).state).toBe("abandoned");
    expect((await service.getPurchase(OWNER, second.id)).state).toBe("awaiting_approval");
  });

  it("sends the owner to the agent for anything but a yes or a no", async () => {
    const { world, text, claudeAsks, quiet, heard } = await open();
    await claudeAsks("one");
    await vi.waitFor(() => expect(heard()).toHaveLength(1));
    await quiet();
    for (const wish of ["cheaper please", "in blue", "under $20"]) expect(await text(wish)).toEqual([expect.stringMatching(/^Claude asked for this one, so tell Claude what you want instead\./)]);
    expect(world.searches).toEqual([]);
    expect(await text("no")).toEqual([expect.stringContaining("turned it down")]);
  });

  it("notices a decision that was made in the console", async () => {
    const { claudeAsks, hears, service, text, heard } = await open();
    const asked = await claudeAsks("cable");
    await hears(/Keyboard cable/);
    await service.decline(OWNER, asked.id);
    expect(await text("yes")).toEqual([expect.stringContaining("nothing to answer")]);
    const other = await claudeAsks("stand");
    await service.approve(OWNER, other.id, other.quoteHash ?? "");
    await hears(/^Pay \$46\.00 for Keyboard stand/);
    expect(heard().join()).not.toContain("Nothing was bought");
  });
});

describe("the conversation", () => {
  it("carries on after a restart and tells what happened meanwhile, once", async () => {
    const { world, text, restart, close, hears, heard, purchases } = await open();
    await text("keyboard");
    await restart();
    await text("yes");
    await hears(/^Pay \$56/);
    await close();
    world.order = order({ total: 5_600 });
    await vi.waitFor(async () => expect((await purchases())[0]?.state).toBe("confirmed"), 10_000);
    await restart();
    await hears(/^Ordered: Keyboard one/);
    await restart();
    await text("help");
    expect(heard().filter((line) => line.startsWith("Ordered"))).toHaveLength(1);
  });

  it("does not repeat old purchases to somebody who is new here", async () => {
    const { world, claudeAsks, service, close, restart, quiet, heard, purchases } = await open();
    await close();
    const old = await claudeAsks("cable");
    await service.approve(OWNER, old.id, old.quoteHash ?? "");
    await vi.waitFor(async () => expect((await purchases())[0]?.state).toBe("handed_off"), 10_000);
    world.memory = null;
    await restart();
    await quiet();
    expect(heard()).toEqual([]);
    world.order = order({ total: 4_600 });
    await vi.waitFor(() => expect(heard()).toEqual([expect.stringMatching(/^Ordered: Keyboard cable/)]), 10_000);
  });

  it("goes quiet after STOP, and catches up after START", async () => {
    const { world, text, claudeAsks, service, heard, hears } = await open();
    expect(await text("stop")).toEqual([expect.stringContaining("START")]);
    const asked = await claudeAsks("cable");
    await service.approve(OWNER, asked.id, asked.quoteHash ?? "");
    await service.waitForChange(OWNER, asked.id, ["awaiting_approval", "approved", "paying"], 10_000);
    expect(await text("keyboard")).toEqual([expect.stringContaining("Text START")]);
    expect(world.searches).toEqual([]);
    expect(heard().join()).not.toContain("Keyboard cable");
    await text("START");
    await hears(/^Pay \$46\.00 for Keyboard cable/);
  });

  it("lets go of the open offer when a new search starts or the owner is done", async () => {
    const { text, purchases } = await open();
    await text("keyboard");
    await text("quiet keyboard");
    expect((await purchases()).map(({ state }) => state).toSorted()).toEqual(["abandoned", "awaiting_approval"]);
    expect(await text("done")).toEqual([expect.stringContaining("stopped looking")]);
    expect((await purchases()).every(({ state }) => state === "abandoned")).toBe(true);
  });

  it("does not keep a card number", async () => {
    const { world, text, conversation } = await open();
    expect(await text("use 4242 4242 4242 4242 for it")).toEqual([expect.stringContaining("never text a card number")]);
    expect(JSON.stringify([world.memory, conversation()])).not.toMatch(/4242/);
    expect(world.searches).toEqual([]);
  });
});
