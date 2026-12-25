import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppInfoSchema, AuditEventSchema, ProductPageSchema, type Purchase, PurchaseSchema, type PurchaseState, Secret, StoreAccountStatusSchema, TextConversationSchema } from "@browsernet/contracts";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { LONG_AGO, ADDRESS, FakeShop, KEY, STORE, TOKEN, VARIANT } from "../../../packages/shop/test/fake-shop.ts";
import { openAgentRegistry } from "../src/agents.ts";
import { createCredentials } from "../src/credentials.ts";
import { type LiveOptions, startLive } from "../src/index.ts";
import { createSecretMemory } from "@browsernet/contracts/secret-file";

const request = { merchantId: STORE, sku: VARIANT, quantity: 1, maxTotal: 5_000, reason: "Cold feet" };

async function open({ signedIn = true, ...options }: LiveOptions & { signedIn?: boolean } = {}) {
  const shop = await new FakeShop().start();
  onTestFinished(() => shop.stop());
  const accountFile = createSecretMemory();
  if (signedIn) await accountFile.save({ state: "connected", accessToken: TOKEN, connectedAt: "2026-01-01T00:00:00.000Z", expiresAt: null });
  const live = await startLive({ port: 0, shop: { url: shop.url, authUrl: shop.url, sitesSince: LONG_AGO }, accountFile, timing: { reconcileInitialMs: 20, reconcileMaxMs: 50, orderWatchIntervalMs: 50 }, ...options });
  onTestFinished(() => live.close());

  async function call(as: "agent" | "owner", method: "GET" | "POST", path: string, body?: unknown, key = "one") {
    const response = await fetch(`${live.apiUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${as === "agent" ? live.agentKey : live.ownerToken}`, "idempotency-key": key, ...(body !== undefined && { "content-type": "application/json" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as unknown };
  }
  const get = async (as: "agent" | "owner", id: string): Promise<Purchase> => PurchaseSchema.parse((await call(as, "GET", `/v1/purchases/${id}`)).body);
  async function leaves(id: string, states: PurchaseState[]): Promise<Purchase> {
    return PurchaseSchema.parse((await call("owner", "GET", `/v1/purchases/${id}?wait_ms=20000&while=${states.join(",")}`)).body);
  }
  async function ask(changes: Partial<typeof request> = {}, key?: string): Promise<Purchase> {
    const { id } = PurchaseSchema.parse((await call("agent", "POST", "/v1/purchases", { ...request, ...changes }, key)).body);
    return leaves(id, ["draft", "quoted"]);
  }
  return { shop, live, call, get, leaves, ask };
}

it("calls off at the start what an agent asked for that was disconnected before, when that was not finished", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "browsernet-live-"));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const kept = { dataDir, agentsFile: createSecretMemory(), credentials: createCredentials() };
  const first = await open(kept);
  const { id } = await first.ask();
  await first.live.close();
  // The first half of a disconnect, after which BrowserNet lost its power.
  const agents = await openAgentRegistry({ file: kept.agentsFile });
  await agents.disconnect("agent-local");
  await agents.close();

  const second = await open(kept);
  expect(await second.get("owner", id)).toMatchObject({ state: "abandoned", approval: null });
});

describe("real stores", () => {
  it("goes from a search to an order that the owner paid, without the agent seeing the address or a link", async () => {
    const { shop, live, call, get, leaves, ask } = await open();
    const page = ProductPageSchema.parse((await call("agent", "POST", "/v1/products/search", { query: "wool socks" })).body);
    const offer = page.products[0]?.offers[0];
    expect(offer).toMatchObject({ merchantId: STORE, sku: VARIANT });

    const quoted = await ask({ merchantId: offer?.merchantId ?? "", sku: offer?.sku ?? "" });
    expect(quoted).toMatchObject({ state: "awaiting_approval", merchantName: "Merinos", payer: "owner", quote: { totals: { total: 1_821 } }, review: { shipTo: expect.stringContaining(ADDRESS.street_address) } });
    const seen = await get("agent", quoted.id);
    expect(seen.review).toBeNull();

    const approved = await call("owner", "POST", `/v1/purchases/${quoted.id}/approve`, { quoteHash: quoted.quoteHash });
    expect(approved.status).toBe(200);
    const ready = await leaves(quoted.id, ["awaiting_approval", "approved", "paying"]);
    expect(ready).toMatchObject({ state: "handed_off", handoff: { reason: "OWNER_PAYMENT", continueUrl: expect.stringContaining(KEY) }, submittedAt: null });
    expect(JSON.stringify(await get("agent", quoted.id))).not.toMatch(new RegExp(`${KEY}|${ADDRESS.street_address}`));

    shop.change = (checkout) => ({ ...checkout, status: "completed", order: { id: "gid://shopify/Order/5551234567890", label: "#2042", permalink_url: `https://${STORE}/orders/1?key=order-key` } });
    expect((await call("agent", "POST", `/v1/purchases/${quoted.id}/check`)).status).toBe(403);
    await call("owner", "POST", `/v1/purchases/${quoted.id}/check`);
    const confirmed = await leaves(quoted.id, ["handed_off"]);
    expect(confirmed).toMatchObject({ state: "confirmed", order: { label: "#2042", total: 1_821 }, card: null });
    expect(JSON.stringify(await get("agent", quoted.id))).not.toContain("order-key");

    const audit = z.object({ events: z.array(AuditEventSchema), intact: z.boolean() }).parse((await call("owner", "GET", `/v1/purchases/${quoted.id}/audit`)).body);
    expect(audit.intact).toBe(true);
    for (const secret of [KEY, TOKEN, ADDRESS.street_address, live.ownerToken, "order-key"]) expect(JSON.stringify(audit)).not.toContain(secret);
    expect(shop.received.map(({ tool }) => tool)).not.toContain("complete_checkout");
  });

  it("lets the owner say which order it was when the checkout is gone and two of them fit", async () => {
    const { shop, call, get, leaves, ask } = await open();
    const quoted = await ask();
    const inHistory = (number: string) => ({
      id: number,
      label: `#${number}`,
      placed_at: new Date().toISOString(),
      seller: { name: "Merinos", domain: "merino.example" },
      status: "confirmed",
      currency: "USD",
      totals: [{ type: "total", amount: 1_821 }],
      line_items: [{ item: { title: "Merino Wool Socks" }, quantity: { total: 1, fulfilled: 0 } }],
    });
    // Before anybody looks, because Shop may only be asked again a minute later.
    shop.orders = [inHistory("9001"), inHistory("9002")];
    await call("owner", "POST", `/v1/purchases/${quoted.id}/approve`, { quoteHash: quoted.quoteHash });
    await leaves(quoted.id, ["awaiting_approval", "approved", "paying"]);
    shop.checkouts.clear();
    await vi.waitFor(async () => {
      await call("owner", "POST", `/v1/purchases/${quoted.id}/check`);
      const found = await get("owner", quoted.id);
      expect(found.candidates).toHaveLength(2);
      // A look that began before the checkout was gone can still find the orders.
      expect(found.handoff?.reason).toBe("CHECKOUT_OVER");
    }, 10_000);
    expect(await get("agent", quoted.id)).toMatchObject({ state: "handed_off", handoff: { reason: "CHECKOUT_OVER" }, candidates: [] });
    const { candidates } = await get("owner", quoted.id);
    const second = candidates.find(({ order }) => order.label === "#9002")?.order.id;
    expect((await call("agent", "POST", `/v1/purchases/${quoted.id}/claim`, { orderId: second })).status).toBe(403);
    expect((await call("owner", "POST", `/v1/purchases/${quoted.id}/claim`, { orderId: "9003" })).status).toBe(409);
    expect(await call("owner", "POST", `/v1/purchases/${quoted.id}/claim`, { orderId: second })).toMatchObject({ status: 200, body: { state: "confirmed", order: { label: "#9002" } } });
  });

  it("does not hand over a checkout that no longer matches the approval", async () => {
    const { shop, call, leaves, ask } = await open();
    const quoted = await ask();
    shop.change = (checkout) => ({ ...checkout, totals: [{ type: "subtotal", amount: 999 }, { type: "fulfillment", amount: 5_000 }, { type: "total", amount: 5_999 }] });
    await call("owner", "POST", `/v1/purchases/${quoted.id}/approve`, { quoteHash: quoted.quoteHash });
    expect(await leaves(quoted.id, ["awaiting_approval", "approved", "paying"])).toMatchObject({ state: "failed", failure: { code: "TOTAL_MISMATCH" }, handoff: null });
  });

  it("finishes with play money after a YES by text, and neither the owner nor the store gets anything to pay", async () => {
    const { shop, call } = await open({ playMoney: true });
    expect(AppInfoSchema.parse((await call("owner", "GET", "/v1/app")).body).mode).toBe("play");
    const texts = async (): Promise<string[]> => TextConversationSchema.parse((await call("owner", "GET", "/v1/texts")).body).messages.map(({ text }) => text);
    const text = async (words: string) => {
      const { messages } = TextConversationSchema.parse((await call("owner", "GET", "/v1/texts")).body);
      return call("owner", "POST", "/v1/texts", { text: words, seen: messages.at(-1)?.id ?? null });
    };
    await text("wool socks under $30");
    await vi.waitFor(async () => expect((await texts()).at(-1)).toContain("Buy it?"), 10_000);
    expect((await texts()).at(-1)).toContain('$18.21 from "Merinos"');
    expect((await texts()).at(-1)).toContain("This is play money: a YES buys nothing real.");
    await text("YES");
    await vi.waitFor(async () => expect((await texts()).at(-1)).toBe('Done with play money: "Merino Wool Socks - White" from "Merinos" for $18.21. The store got no order, so nothing was really bought.'), 10_000);

    const [bought] = z.array(PurchaseSchema).parse((await call("owner", "GET", "/v1/purchases")).body);
    expect(bought).toMatchObject({ state: "confirmed", handoff: null, order: { id: expect.stringMatching(/^PLAY-MONEY-/), total: 1_821 } });
    expect((await call("owner", "GET", `/v1/purchases/${bought?.id}/receipt`)).body).toMatchObject({ isPlayMoney: true, card: null });
    // The checkout's key would open the real payment page.
    expect(JSON.stringify([bought, await texts(), (await call("owner", "GET", `/v1/purchases/${bought?.id}/audit`)).body])).not.toContain(KEY);
    expect(shop.received.map(({ tool }) => tool)).not.toContain("complete_checkout");
  });

  it("texts a link for Shop when it is not connected, and goes on with the same item once the owner has used it", async () => {
    const { shop, call } = await open({ playMoney: true, signedIn: false, shopRegistration: { clientId: "browsernet", clientSecret: new Secret("registration-secret") } });
    const texts = async (): Promise<string[]> => TextConversationSchema.parse((await call("owner", "GET", "/v1/texts")).body).messages.map(({ text }) => text);
    const text = async (words: string) => {
      const { messages } = TextConversationSchema.parse((await call("owner", "GET", "/v1/texts")).body);
      return call("owner", "POST", "/v1/texts", { text: words, seen: messages.at(-1)?.id ?? null });
    };
    await text("wool socks under $30");
    await vi.waitFor(async () => expect((await texts()).at(-1)).toContain("Connect it here:\nhttps://accounts.shop.app/device?user_code=ABCD-EFGH\nOnly allow it if Shop shows the code ABCD-EFGH."), 10_000);
    // Nothing is opened at a store before it is known where to deliver.
    expect(shop.received.map(({ tool }) => tool)).not.toContain("create_checkout");
    shop.device = "approved";
    await vi.waitFor(async () => expect((await texts()).at(-1)).toContain("Buy it?"), 10_000);
    expect((await texts()).at(-2)).toMatch(/^Shop is connected\. It ends the connection in (?:59|60) minutes/);
    expect((await texts()).at(-1)).toContain(`To Sam Lee, ${ADDRESS.street_address}`);
    // One that comes this fast could still be about Shop.
    await text("YES");
    await vi.waitFor(async () => expect((await texts()).at(-1)).toContain('reply YES again to buy "Merino Wool Socks - White"'), 10_000);
    await text("YES");
    await vi.waitFor(async () => expect((await texts()).at(-1)).toMatch(/^Done with play money: "Merino Wool Socks/), 10_000);
    const all = JSON.stringify([await texts(), (await call("owner", "GET", "/v1/purchases")).body]);
    for (const secret of ["device-secret", TOKEN, "registration-secret"]) expect(all).not.toContain(secret);
  });

  it.each([
    ["TOTAL_MISMATCH", (checkout: Record<string, unknown>) => ({ ...checkout, totals: [{ type: "subtotal", amount: 999 }, { type: "fulfillment", amount: 5_000 }, { type: "total", amount: 5_999 }] })],
    ["TERMS_CHANGED", (checkout: Record<string, unknown>) => ({ ...checkout, messages: [{ type: "warning", code: "final_sale", content: "No returns on this item.", presentation: "disclosure" }] })],
  ])("stops with play money at the same change as with real money: %s", async (code, change) => {
    for (const playMoney of [true, false]) {
      const { shop, call, leaves, ask } = await open({ playMoney });
      const quoted = await ask();
      expect(quoted.state).toBe("awaiting_approval");
      shop.change = change;
      await call("owner", "POST", `/v1/purchases/${quoted.id}/approve`, { quoteHash: quoted.quoteHash });
      expect(await leaves(quoted.id, ["awaiting_approval", "approved", "paying", "submitted"])).toMatchObject({ state: "failed", failure: { code }, order: null });
    }
  });

  it("keeps the owner's limits and knows no store of another kind", async () => {
    const { call, ask } = await open({ perPurchaseCap: 1_500 });
    expect(await ask()).toMatchObject({ state: "failed", failure: { code: "OVER_CAP" } });
    expect((await call("agent", "POST", "/v1/purchases", { ...request, merchantId: "evil.example" }, "two")).status).toBe(400);
  });

  it("asks for the Shop account first, and goes on by itself as soon as it is connected", async () => {
    const { shop, call, ask, leaves } = await open({ signedIn: false });
    const { id } = await ask();
    expect((await call("owner", "GET", `/v1/purchases/${id}`)).body).toMatchObject({ state: "on_hold", hold: { message: expect.stringContaining("Shop account is not connected") }, merchantName: "Merinos", listing: { title: "Merino Wool Socks", price: 999, currency: "USD" }, failure: null });
    // The owner hears of it by text as well, whichever agent it was.
    const texts = async (): Promise<string[]> => TextConversationSchema.parse((await call("owner", "GET", "/v1/texts")).body).messages.map(({ text }) => text);
    await vi.waitFor(async () => expect((await texts()).at(-1)).toMatch(/ picked "Merino Wool Socks", \$9\.99 before delivery and taxes\. I need your Shop account [^]*user_code=ABCD-EFGH/), 5_000);
    expect((await call("agent", "POST", `/v1/purchases/${id}/retry`)).status).toBe(403);

    const status = async () => StoreAccountStatusSchema.parse((await call("owner", "GET", "/v1/store-account")).body);
    // Without a registration there is one kind of sign-in, so the console and the text lead to the same page.
    const connecting = await call("owner", "POST", "/v1/store-account/connect");
    expect(connecting.body).toMatchObject({ state: "connecting", signIn: { code: "ABCD-EFGH" } });
    expect(JSON.stringify(connecting.body)).not.toContain("device-secret");
    shop.device = "approved";
    await vi.waitFor(async () => expect(await status()).toMatchObject({ state: "connected", deliverTo: expect.stringContaining("Example Way") }), 5_000);
    expect(await leaves(id, ["draft", "on_hold", "quoted"])).toMatchObject({ id, state: "awaiting_approval", hold: null });
    expect(await ask({}, "two")).toMatchObject({ state: "awaiting_approval" });
  });

  it("goes on with everything that waited for the Shop account, each with its own price", async () => {
    const { shop, call, ask, leaves } = await open({ playMoney: true, signedIn: false });
    const waiting = await Promise.all([ask({ quantity: 1 }, "one"), ask({ quantity: 2 }, "two")]);
    expect(waiting.map(({ state }) => state)).toEqual(["on_hold", "on_hold"]);
    shop.device = "approved";
    await call("owner", "POST", "/v1/store-account/connect");
    const quoted = await Promise.all(waiting.map(({ id }) => vi.waitFor(async () => {
      const now = await leaves(id, ["draft", "on_hold", "quoted"]);
      expect(now.state).toBe("awaiting_approval");
      return now;
    }, 10_000)));
    expect(quoted.map(({ quote }) => quote?.totals.total)).toEqual([1_821, 2_820]);
    await Promise.all(quoted.map(({ id, quoteHash }) => call("owner", "POST", `/v1/purchases/${id}/approve`, { quoteHash })));
    const bought = await Promise.all(quoted.map(({ id }) => leaves(id, ["awaiting_approval", "approved", "paying", "submitted"])));
    expect(bought).toMatchObject([{ state: "confirmed", order: { total: 1_821 } }, { state: "confirmed", order: { total: 2_820 } }]);
  });
});
