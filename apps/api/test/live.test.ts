import { AppInfoSchema, AuditEventSchema, ProductPageSchema, type Purchase, PurchaseSchema, type PurchaseState, StoreAccountStatusSchema, TextConversationSchema } from "@browsernet/contracts";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { ADDRESS, FakeShop, KEY, STORE, TOKEN, VARIANT } from "../../../packages/shop/test/fake-shop.ts";
import { type LiveOptions, startLive } from "../src/index.ts";
import { createSecretMemory } from "../src/secret-file.ts";

const request = { merchantId: STORE, sku: VARIANT, quantity: 1, maxTotal: 5_000, reason: "Cold feet" };

async function open({ signedIn = true, ...options }: LiveOptions & { signedIn?: boolean } = {}) {
  const shop = await new FakeShop().start();
  onTestFinished(() => shop.stop());
  const accountFile = createSecretMemory();
  if (signedIn) await accountFile.save({ state: "connected", accessToken: TOKEN, connectedAt: "2026-01-01T00:00:00.000Z", expiresAt: null });
  const live = await startLive({ port: 0, shop: { url: shop.url, authUrl: shop.url }, accountFile, timing: { reconcileInitialMs: 20, reconcileMaxMs: 50, orderWatchIntervalMs: 50 }, ...options });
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
    await call("owner", "POST", `/v1/purchases/${quoted.id}/approve`, { quoteHash: quoted.quoteHash });
    await leaves(quoted.id, ["awaiting_approval", "approved", "paying"]);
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
    shop.orders = [inHistory("9001"), inHistory("9002")];
    shop.checkout = {};
    await vi.waitFor(async () => {
      await call("owner", "POST", `/v1/purchases/${quoted.id}/check`);
      expect((await get("owner", quoted.id)).candidates).toHaveLength(2);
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
    const text = (words: string) => call("owner", "POST", "/v1/texts", { text: words });
    await text("wool socks under $30");
    await vi.waitFor(async () => expect((await texts()).at(-1)).toContain("Buy it?"), 10_000);
    expect((await texts()).at(-1)).toContain("$18.21 from Merinos");
    expect((await texts()).at(-1)).toContain("This is play money: a YES buys nothing real.");
    await text("YES");
    await vi.waitFor(async () => expect((await texts()).at(-1)).toBe("Done with play money: Merino Wool Socks - White from Merinos for $18.21. The store got no order, so nothing was really bought."), 10_000);

    const [bought] = z.array(PurchaseSchema).parse((await call("owner", "GET", "/v1/purchases")).body);
    expect(bought).toMatchObject({ state: "confirmed", handoff: null, order: { id: expect.stringMatching(/^PLAY-MONEY-/), total: 1_821 } });
    // The checkout's key would open the real payment page.
    expect(JSON.stringify([bought, await texts(), (await call("owner", "GET", `/v1/purchases/${bought?.id}/audit`)).body])).not.toContain(KEY);
    expect(shop.received.map(({ tool }) => tool)).not.toContain("complete_checkout");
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

  it("asks for the Shop account first, and works as soon as it is connected", async () => {
    const { shop, call, ask } = await open({ signedIn: false });
    expect(await ask()).toMatchObject({ state: "failed", failure: { code: "ACCOUNT_NOT_READY" } });

    const status = async () => StoreAccountStatusSchema.parse((await call("owner", "GET", "/v1/store-account")).body);
    expect((await status()).state).toBe("disconnected");
    const connecting = await call("owner", "POST", "/v1/store-account/connect");
    expect(connecting.body).toMatchObject({ state: "connecting", signIn: { code: "ABCD-EFGH" } });
    expect(JSON.stringify(connecting.body)).not.toContain("device-secret");
    shop.device = "approved";
    await vi.waitFor(async () => expect(await status()).toMatchObject({ state: "connected", deliverTo: expect.stringContaining("Example Way") }), 5_000);
    expect(await ask({}, "two")).toMatchObject({ state: "awaiting_approval" });
  });
});
