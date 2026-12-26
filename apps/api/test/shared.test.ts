import { createHash, randomBytes } from "node:crypto";
import { PurchaseSchema, type Purchase, type PurchaseState, Secret } from "@browsernet/contracts";
import { openPglite } from "@browsernet/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { ADDRESS, KEY, STORE, VARIANT } from "../../../packages/shop/test/fake-shop.ts";
import { newVaultKey } from "../src/vault.ts";
import { faulty } from "./faulty-database.ts";
import { rawRequest } from "./helpers.ts";
import { ANN, BEN, CAT, gate, openWorld, until } from "./shared-world.ts";

type World = Awaited<ReturnType<typeof openWorld>>;

const REQUEST = { merchantId: STORE, sku: VARIANT, quantity: 1, maxTotal: 5_000, reason: "Cold feet" };
const RETURN_TO = "http://localhost:33418/callback";

const agentKey = async (world: World, session: string, name = "My agent"): Promise<string> => z.object({ key: z.string() }).parse((await world.call(session, "POST", "/v1/agents", { name })).body).key;

const get = async (world: World, credential: string, id: string): Promise<Purchase> => PurchaseSchema.parse((await world.call(credential, "GET", `/v1/purchases/${id}`)).body);

async function leaves(world: World, credential: string, id: string, states: PurchaseState[]): Promise<Purchase> {
  return PurchaseSchema.parse((await world.call(credential, "GET", `/v1/purchases/${id}?wait_ms=20000&while=${states.join(",")}`)).body);
}

async function askFor(world: World, key: string): Promise<Purchase> {
  const { id } = PurchaseSchema.parse((await world.call(key, "POST", "/v1/purchases", REQUEST)).body);
  return leaves(world, key, id, ["draft", "quoted"]);
}

/** An agent app signs in the way that MCP clients do, up to the page where its owner decides. */
async function appAsks(world: World, returnUri = RETURN_TO) {
  const verifier = randomBytes(32).toString("base64url");
  const client = z.object({ client_id: z.string() }).parse((await world.call(null, "POST", "/oauth/register", { client_name: "Claude", redirect_uris: [returnUri] })).body).client_id;
  const query = new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: returnUri, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "s" });
  const ask = async (): Promise<string> => {
    const response = await fetch(`${world.running().apiUrl}/oauth/authorize?${query.toString()}`, { redirect: "manual" });
    return new URL(response.headers.get("location") ?? "").pathname.replace("/connect/", "");
  };
  const requestId = await ask();
  const token = async (fields: Record<string, string>) => {
    const answer = await fetch(`${world.running().apiUrl}/oauth/token`, { method: "POST", body: new URLSearchParams({ client_id: client, ...fields }) });
    return { status: answer.status, body: z.object({ access_token: z.string(), refresh_token: z.string() }).catch({ access_token: "none", refresh_token: "none" }).parse(await answer.json()) };
  };
  return { requestId, ask, token, exchange: (returnTo: string) => token({ grant_type: "authorization_code", code: new URL(returnTo).searchParams.get("code") ?? "", redirect_uri: returnUri, code_verifier: verifier }) };
}

describe("a real purchase that happens only by text", () => {
  it("goes from the first text to the receipt, and only the store's word counts as bought", async () => {
    // Every part of BrowserNet has to see the hours go by, and the timers have to stay real.
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    const world = await openWorld({ playMoney: false, publicUrl: "https://browsernet.example" });
    const ann = await world.signUp(ANN);
    const heard = (): string[] => world.photon.textsTo(ANN);
    const hears = (wanted: RegExp) => until(() => expect(heard().filter((text) => wanted.test(text))).toHaveLength(1));
    world.photon.receive("wool socks under $30", { from: ANN });
    await hears(/I need your Shop account[^\n]*\nhttps:\/\/browsernet\.example\/connections\/shop\n/);
    await world.connectShop(ann);
    await hears(/^Shop is connected\. I am getting the full price now\.$/);
    await hears(/\$18\.21[^]*Buy it\? /);
    expect(heard().join()).not.toContain("play money");
    world.photon.receive("YES", { from: ANN });
    await hears(/^Pay \$18\.21 for "Merino Wool Socks[^\n]* here:\nhttps:\/\/\S+\nOnly pay if the page shows \$18\.21\./);
    // The store has nothing to say yet, and neither has BrowserNet.
    const { id } = z.array(PurchaseSchema).length(1).parse((await world.call(ann, "GET", "/v1/purchases")).body)[0] ?? { id: "" };
    expect((await world.call(ann, "POST", `/v1/purchases/${id}/check`)).body).toMatchObject({ state: "handed_off", order: null });
    expect(heard().filter((text) => text.startsWith("Ordered"))).toEqual([]);
    const look = async (): Promise<void> => {
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await world.call(ann, "POST", `/v1/purchases/${id}/check`);
    };
    // Right after the payment, the store has the order but no number for it.
    const completed = (label?: string): void => {
      world.shop.change = (checkout) => ({ ...checkout, status: "completed", order: { id: "gid://shopify/Order/1052", label, permalink_url: `https://${STORE}/orders/1052` } });
    };
    completed();
    await look();
    await hears(/^Ordered: "Merino Wool Socks[^\n]* for \$18\.21\. [^\n]*I do not have its number yet\. I will text you if anything changes\./);
    completed("#1052");
    await look();
    await hears(/^The order number for "Merino Wool Socks[^\n]* is #1052\.$/);
    // From here on, Shop's order history has the news.
    const shows = (status: string | null, estimate?: string): void => {
      const parcel = { type: "in_transit", status, occurred_at: new Date().toISOString(), carrier: "UPS", tracking_number: "1Z", tracking_url: "https://www.ups.com/track?num=1Z" };
      world.shop.orders = [{ id: "shop-1", label: "#1052", placed_at: new Date().toISOString(), seller: { name: "Merinos", domain: STORE }, status: "confirmed", currency: "USD", totals: [{ type: "total", amount: 1_821 }], line_items: [{ item: { title: "Merino Wool Socks" }, quantity: { original: 1, total: 1, fulfilled: status === null ? 0 : 1 } }], fulfillment: { events: status === null ? [] : [parcel], expectations: [{ description: estimate }] } }];
    };
    shows(null, "Arrives in 5-8 business days");
    await look();
    await hears(/^Delivery estimate for "Merino Wool Socks[^\n]*: "Arrives in 5-8 business days"\.$/);
    shows("IN_TRANSIT", "2027-01-05");
    await look();
    await hears(/ is on its way\. Delivery estimate: "Tue, Jan 5"\. Carrier: "UPS"\.\nTrack it here:\nhttps:\/\/www\.ups\.com\/track\?num=1Z$/);
    shows("OUT_FOR_DELIVERY", "2027-01-05");
    await look();
    await hears(/ is out for delivery\. Carrier: "UPS"\./);
    shows("DELIVERED");
    await look();
    await hears(/ was delivered\. Carrier: "UPS"\./);
    // Everything was told once, and nothing twice in other words.
    expect(heard().filter((text) => /Delivery estimate/.test(text))).toHaveLength(2);
    expect(heard().filter((text) => /#1052/.test(text))).toHaveLength(1);
    // Paid by the owner at the store, and by nobody else.
    expect(world.shop.received.some(({ tool }) => tool === "complete_checkout")).toBe(false);
    expect(world.reports).toEqual([]);
  });

  it("does not take the item's name for the order's number, which is what Shop shows when it knows none", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    const world = await openWorld({ playMoney: false, publicUrl: "https://browsernet.example" });
    const ann = await world.signUp(ANN);
    const heard = (): string[] => world.photon.textsTo(ANN);
    const hears = (wanted: RegExp) => until(() => expect(heard().filter((text) => wanted.test(text))).toHaveLength(1));
    await world.connectShop(ann);
    world.photon.receive("wool socks under $30", { from: ANN });
    await hears(/Buy it\? /);
    world.photon.receive("YES", { from: ANN });
    await hears(/^Pay \$18\.21/);
    const { id } = z.array(PurchaseSchema).length(1).parse((await world.call(ann, "GET", "/v1/purchases")).body)[0] ?? { id: "" };
    const look = async (minutes: number): Promise<void> => {
      vi.setSystemTime(Date.now() + minutes * 60_000);
      await world.call(ann, "POST", `/v1/purchases/${id}/check`);
    };
    const completed = (label?: string): void => {
      world.shop.change = (checkout) => ({ ...checkout, status: "completed", order: { id: "gid://shopify/Order/1052", label, permalink_url: `https://${STORE}/orders/1052` } });
    };
    completed();
    await look(1);
    await hears(/^Ordered: /);
    world.shop.orders = [{ id: "shop-1", label: "Merino Wool Socks", placed_at: new Date().toISOString(), seller: { name: "Merinos", domain: STORE }, status: "confirmed", currency: "USD", totals: [{ type: "total", amount: 1_821 }], line_items: [{ item: { title: "Merino Wool Socks" }, quantity: { original: 1, total: 1, fulfilled: 0 } }], fulfillment: { events: [], expectations: [{ description: "Expected by Jan 5" }] } }];
    await look(70);
    await hears(/^Delivery estimate for [^\n]*: "Expected by Jan 5"\.$/);
    expect(heard().filter((text) => /order number/i.test(text))).toEqual([]);
    expect((await get(world, ann, id)).order).not.toHaveProperty("label");
    // The number still comes when the checkout has it later.
    completed("#1052");
    await look(70);
    await hears(/^The order number for "Merino Wool Socks[^\n]* is #1052\.$/);
  });
});

describe("two people on one BrowserNet", () => {
  it("buy next to each other, each with their own agent, Shop account and phone", async () => {
    const world = await openWorld();
    const [ann, ben] = [await world.signUp(ANN), await world.signUp(BEN)];
    const [annKey, benKey] = [await agentKey(world, ann), await agentKey(world, ben)];
    await world.connectShop(ann);
    await world.connectShop(ben);

    const hers = await askFor(world, annKey);
    expect(hers).toMatchObject({ state: "awaiting_approval" });
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toContain("Buy it? Reply YES or NO."));
    const benHeard = world.photon.textsTo(BEN).length;

    // Ben's YES is for nothing, because nobody asked him.
    world.photon.receive("YES", { from: BEN });
    await until(() => expect(world.photon.textsTo(BEN).length).toBe(benHeard + 1));
    expect(world.photon.textsTo(BEN).at(-1)).toContain("There is nothing to answer right now");
    expect((await get(world, ann, hers.id)).state).toBe("awaiting_approval");

    // Nothing of hers opens with anything of his, whoever's name it goes under.
    for (const credential of [ben, benKey]) {
      expect((await world.call(credential, "GET", `/v1/purchases/${hers.id}`)).status).toBe(404);
      expect((await world.call(credential, "GET", `/v1/purchases/${hers.id}/receipt`)).status).toBe(404);
      expect((await world.call(credential, "POST", `/v1/purchases/${hers.id}/cancel`, {})).status).toBe(404);
      expect((await world.call(credential, "GET", "/v1/purchases")).body).toEqual([]);
    }
    for (const [action, body] of [["approve", { quoteHash: hers.quoteHash }], ["decline", {}], ["check", {}], ["retry", {}], ["claim", { orderId: "1" }]] as const) {
      expect((await world.call(ben, "POST", `/v1/purchases/${hers.id}/${action}`, body)).status).toBe(404);
    }
    expect((await world.call(ben, "GET", `/v1/purchases/${hers.id}/audit`)).status).toBe(404);
    expect((await world.call(ben, "GET", "/v1/metrics")).body).toMatchObject({ purchases: 0 });
    const agents = z.array(z.object({ id: z.string() })).parse((await world.call(ann, "GET", "/v1/agents")).body);
    expect((await world.call(ben, "POST", `/v1/agents/${agents[0]?.id}/disconnect`, {})).status).toBe(404);
    expect(await world.texts(ben)).toHaveLength(3);

    // Only Ann's own YES counts.
    world.photon.receive("YES", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toMatch(/^Done with play money: "Merino Wool Socks/));
    expect((await get(world, ann, hers.id)).approval?.approvedBy).not.toBe("owner");

    const tokens = world.shop.received.filter(({ tool }) => tool === "create_checkout").map(({ token }) => token);
    expect(tokens).toEqual(["registered-token-1"]);
    expect(await askFor(world, benKey)).toMatchObject({ state: "awaiting_approval" });
    expect(world.shop.received.filter(({ tool }) => tool === "create_checkout").at(-1)?.token).toBe("registered-token-2");
  });

  it("each get their own answers, however many requests come at the same time", async () => {
    const world = await openWorld();
    const both = await Promise.all(
      [ANN, BEN].map(async (phone, i) => {
        const session = await world.signUp(phone);
        const key = await agentKey(world, session, `Agent of ${phone}`);
        await world.connectShop(session);
        const { id } = PurchaseSchema.parse((await world.call(key, "POST", "/v1/purchases", { ...REQUEST, reason: `Only for ${phone}`, quantity: i + 1, maxTotal: 9_000 })).body);
        return { phone, session, key, id };
      }),
    );
    const ask = async (i: number) => {
      const [me, other] = Math.floor(i / 6) % 2 === 0 ? both : both.toReversed();
      if (me === undefined || other === undefined) throw new Error("nobody");
      const paths = ["/v1/purchases", "/v1/agents", "/v1/texts", `/v1/purchases/${me.id}`, `/v1/purchases/${me.id}/audit`, `/v1/purchases/${other.id}`];
      const path = paths[i % paths.length] ?? "";
      const { status, body } = await world.call(path === "/v1/purchases" && i % 4 === 0 ? me.key : me.session, "GET", path);
      const text = JSON.stringify(body);
      return { path: path.replace(me.id, "mine").replace(other.id, "theirs"), status, isMixed: [other.phone, other.id].some((secret) => text.includes(secret)) };
    };
    const seen: Awaited<ReturnType<typeof ask>>[] = [];
    // More at once than a pool has connections, and fewer than the system lets in at the same moment.
    for (let wave = 0; wave < 6; wave += 1) seen.push(...(await Promise.all(Array.from({ length: 60 }, (_, i) => ask(wave * 60 + i)))));
    expect(seen).toHaveLength(360);
    expect(seen.filter(({ path, status, isMixed }) => isMixed || status !== (path.endsWith("theirs") ? 404 : 200))).toEqual([]);
  });

  it.each([
    ["only for a moment", false],
    ["for good", true],
  ])("hear by phone about the item that waited for Shop, when the store has trouble with it %s", async (_name, isLasting) => {
    const world = await openWorld();
    const { photon, shop } = world;
    // As seen on 2026-12-23, seconds after somebody had connected Shop.
    const trouble = { type: "error", code: "something_new", severity: "recoverable", content: "The buyer's spend permission couldn't be checked. Try again later." };
    const [first] = shop.products;
    shop.products = [{ ...first, id: "first" }, { ...first, id: "second" }];
    shop.change = (checkout) => {
      const isFirst = [...shop.checkouts.keys()][0] === checkout["id"];
      return isFirst && (isLasting || shop.calls("get_checkout").length === 0) ? { ...checkout, status: "incomplete", messages: [trouble] } : checkout;
    };
    await world.signUp(ANN);
    photon.receive("wool socks under $30", { from: ANN });
    await until(() => expect(photon.textsTo(ANN).at(-1)).toMatch(/^I found "Merino Wool Socks", [^]*I then go on with your item by myself/));
    const before = photon.textsTo(ANN).length;
    shop.device = "approved";
    await until(() => expect(photon.textsTo(ANN).at(-1)).toContain("Buy it?"));
    expect(photon.textsTo(ANN).slice(before)).toEqual([
      expect.stringMatching(/^Shop is connected\./),
      ...(isLasting ? ['I could not get a full price for "Merino Wool Socks". The store does not accept this order as it is. I am looking for another one.'] : []),
      expect.stringMatching(/^"Merino Wool Socks/),
    ]);
    expect(shop.checkouts.size).toBe(isLasting ? 2 : 1);
  });

  it("let an app in for whoever says yes, and for nobody else", async () => {
    const world = await openWorld();
    const [ann, ben] = [await world.signUp(ANN), await world.signUp(BEN)];
    const app = await appAsks(world);
    expect((await world.call(null, "GET", `/v1/connect-requests/${app.requestId}`)).status).toBe(401);
    // The page is not made for one of them. Whoever answers is the one that it shops for.
    expect((await world.call(ben, "GET", `/v1/connect-requests/${app.requestId}`)).body).toMatchObject({ appName: "Claude", earlier: [] });
    const { returnTo } = z.object({ returnTo: z.string() }).parse((await world.call(ann, "POST", `/v1/connect-requests/${app.requestId}/approve`, { name: "Claude" })).body);
    expect((await world.call(ben, "POST", `/v1/connect-requests/${app.requestId}/approve`, { name: "Claude" })).status).toBe(404);
    const { body: tokens } = await app.exchange(returnTo);
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toMatch(/^Claude can shop for you now\.[^\n]*disconnect it on BrowserNet's Connections page\.$/));
    expect(world.photon.textsTo(BEN).join()).not.toContain("Claude");
    expect((await world.call(ann, "GET", "/v1/agents")).body).toMatchObject([{ name: "Claude", disconnectedAt: null }]);
    expect((await world.call(ben, "GET", "/v1/agents")).body).toEqual([]);

    await askFor(world, tokens.access_token);
    expect((await world.call(ann, "GET", "/v1/purchases")).body).toHaveLength(1);
    expect((await world.call(ben, "GET", "/v1/purchases")).body).toEqual([]);

    // An agent's token names its person. Naming somebody else in it opens nothing.
    const [, annId = ""] = /^bn_access_([a-z2-7]{20})_/.exec(tokens.access_token) ?? [];
    const benId = /^bn_agent_([a-z2-7]{20})_/.exec(await agentKey(world, ben))?.[1] ?? "";
    expect(annId).not.toBe(benId);
    for (const forged of [tokens.access_token.replace(annId, benId), tokens.access_token.replace(annId, "a".repeat(20)), tokens.access_token.replace(`${annId}_`, ""), tokens.refresh_token]) {
      expect((await world.call(forged, "GET", "/v1/purchases")).status).toBe(401);
    }
    expect((await app.token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token.replace(annId, benId) })).status).toBe(400);

    // It also works after a restart, and until Ann ends it.
    await world.restart();
    const renewed = await app.token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    expect(renewed.status).toBe(200);
    expect((await world.call(renewed.body.access_token, "GET", "/v1/purchases")).body).toHaveLength(1);
    const [agent] = z.array(z.object({ id: z.string() })).parse((await world.call(ann, "GET", "/v1/agents")).body);
    await world.call(ann, "POST", `/v1/agents/${agent?.id}/disconnect`, {});
    expect((await world.call(renewed.body.access_token, "GET", "/v1/purchases")).status).toBe(401);
  });

  it("are told how an app that nothing can wake answers their texts", async () => {
    const world = await openWorld();
    const ann = await world.signUp(ANN);
    const app = await appAsks(world);
    const { returnTo } = z.object({ returnTo: z.string() }).parse((await world.call(ann, "POST", `/v1/connect-requests/${app.requestId}/approve`, { name: "Cursor", answersTexts: true })).body);
    await app.exchange(returnTo);
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toMatch(/^Cursor can shop for you now\. It only answers your texts while it waits for them, so tell it in its own app: "Answer my texts on BrowserNet"/));
  });

  it("have their texts answered by an agent in a chat app, which is woken for them", async () => {
    const started: string[] = [];
    const world = await openWorld({ publicUrl: "https://browsernet.example", helperReach: { send: async (_url, init) => (started.push(String(init?.body)), new Response("{}")) } });
    const ann = await world.signUp(ANN);
    const last = () => world.photon.textsTo(ANN).at(-1);
    const app = await appAsks(world, "https://claude.ai/api/mcp/auth_callback");
    const { returnTo } = z.object({ returnTo: z.string() }).parse((await world.call(ann, "POST", `/v1/connect-requests/${app.requestId}/approve`, { name: "Claude", answersTexts: true })).body);
    const { access_token: token } = (await app.exchange(returnTo)).body;
    await until(() => expect(last()).toMatch(/^Claude can shop for you now\. One thing is left to set up before it can answer your texts.*https:\/\/browsernet\.example\/texts\n.*https:\/\/browsernet\.example\/connections$/s));

    const helpers = z.object({ chosen: z.string(), available: z.array(z.object({ canBeWoken: z.boolean() })) });
    const { chosen } = helpers.parse((await world.call(ann, "GET", "/v1/texts/helpers")).body);
    const task = { agentId: chosen, address: "https://api.anthropic.com/v1/claude_code/routines/trig_1/fire", token: `sk-ant-oat01-${"x".repeat(40)}` };
    // No agent may say what is started for its owner.
    expect((await world.call(token, "POST", "/v1/texts/helpers/task", task)).status).toBe(403);
    expect((await world.call(ann, "POST", "/v1/texts/helpers/task", { ...task, address: "https://evil.example/fire" })).status).toBe(400);
    expect((await world.call(ann, "POST", "/v1/texts/helpers/task", task)).body).toEqual({ problem: null });
    await until(() => expect(last()).toMatch(/^Claude answers your texts from now on/));

    world.photon.receive("Is that headset good for small heads?", { from: ANN });
    await until(() => expect(last()).toBe("I am waking Claude for this, which can take a minute or two."));
    await until(() => expect(started).toHaveLength(2));
    expect(started.join()).not.toContain("headset");
    const { turn } = z.object({ turn: z.object({ id: z.string(), text: z.string() }) }).parse((await world.call(token, "POST", "/v1/texts/turns/next", { waitMs: 5_000 })).body);
    expect(started[1]).toContain(turn.id);
    expect(turn.text).toContain("The owner texts: Is that headset good for small heads?");
    await world.call(token, "POST", `/v1/texts/turns/${turn.id}/answer`, { text: "Yes, its band gets quite small." });
    await until(() => expect(last()).toBe("Claude: Yes, its band gets quite small."));

    // It listens for a while, so the next text needs no waking.
    const next = world.call(token, "POST", "/v1/texts/turns/next", { waitMs: 10_000 });
    world.photon.receive("And is the store real?", { from: ANN });
    expect((await next).body).toMatchObject({ turn: { text: expect.stringContaining("And is the store real?") } });
    expect(started).toHaveLength(2);
  });

  it("hear once why their agent could not be woken, and do not wait for it with every text", async () => {
    let status = 200;
    const started: string[] = [];
    const world = await openWorld({ publicUrl: "https://browsernet.example", helperReach: { send: async (_url, init) => (started.push(String(init?.body)), new Response("{}", { status })) } });
    const ann = await world.signUp(ANN);
    const texts = () => world.photon.textsTo(ANN);
    const app = await appAsks(world);
    const { returnTo } = z.object({ returnTo: z.string() }).parse((await world.call(ann, "POST", `/v1/connect-requests/${app.requestId}/approve`, { name: "Claude", answersTexts: true })).body);
    await app.exchange(returnTo);
    const helpers = async () => z.object({ available: z.array(z.object({ id: z.string(), trouble: z.string().nullable() })) }).parse((await world.call(ann, "GET", "/v1/texts/helpers")).body).available[0];
    const task = { agentId: (await helpers())?.id, address: "https://api.anthropic.com/v1/claude_code/routines/trig_1/fire", token: `sk-ant-oat01-${"x".repeat(40)}` };
    expect((await world.call(ann, "POST", "/v1/texts/helpers/task", task)).body).toEqual({ problem: null });
    await until(() => expect(texts().at(-1)).toMatch(/^Claude answers your texts from now on/));

    status = 401;
    world.photon.receive("hello there", { from: ANN });
    const why = "Claude did not answer. Claude did not let BrowserNet start its task. BrowserNet's Texts page shows how to set it up again. Until it is back I answer myself, and I only know simple words.";
    await until(() => expect(texts()).toContain(why));
    expect([started.length, (await helpers())?.trouble]).toEqual([2, "refused"]);
    const before = texts().length;
    world.photon.receive("what can you do", { from: ANN });
    await until(() => expect(texts().length).toBeGreaterThan(before));
    expect([started.length, texts().filter((text) => text === why).length, texts().filter((text) => text.includes("waking")).length]).toEqual([2, 1, 0]);

    // The page tells whoever sets it up again whether it works now.
    expect((await world.call(ann, "POST", "/v1/texts/helpers/task", task)).body).toMatchObject({ problem: expect.stringContaining("did not accept these") });
    status = 200;
    expect((await world.call(ann, "POST", "/v1/texts/helpers/task", task)).body).toEqual({ problem: null });
    expect((await helpers())?.trouble).toBeNull();
    world.photon.receive("hello again", { from: ANN });
    await until(() => expect(texts().at(-1)).toBe("I am waking Claude for this, which can take a minute or two."));
  });

  it("does not lose an app that somebody is deciding about, however many others ask", async () => {
    const world = await openWorld();
    const ann = await world.signUp(ANN);
    const { requestId, ask } = await appAsks(world);
    const unopened = await ask();
    expect((await world.call(ann, "GET", `/v1/connect-requests/${requestId}`)).status).toBe(200);
    for (let round = 0; round < 20; round += 1) await Promise.all(Array.from({ length: 50 }, ask));
    expect((await world.call(ann, "GET", `/v1/connect-requests/${unopened}`)).status).toBe(404);
    expect((await world.call(ann, "POST", `/v1/connect-requests/${requestId}/approve`, { name: "Claude" })).status).toBe(200);
  });

  it("keeps an agent from everything that is for its owner", async () => {
    const world = await openWorld();
    const key = await agentKey(world, await world.signUp(ANN));
    for (const [method, path] of [["GET", "/v1/account"], ["POST", "/v1/account/sign-out"], ["POST", "/v1/account/sign-out-elsewhere"], ["POST", "/v1/account/delete"], ["GET", "/v1/texts"], ["GET", "/v1/agents"], ["GET", "/v1/store-account"]] as const) {
      expect((await world.call(key, method, path, method === "POST" ? {} : undefined)).status).toBe(403);
    }
    expect((await world.call(key, "POST", "/v1/invitations", {})).status).toBe(401);
    for (const path of ["/v1/account/delete", "/v1/account/sign-out"]) expect((await world.call(null, "POST", path, {})).status).toBe(401);
  });

  it("does not let one of them use up the searches of the other", async () => {
    const world = await openWorld();
    const [ann, ben] = [await world.signUp(ANN), await world.signUp(BEN)];
    const answers = await Promise.all(Array.from({ length: 41 }, () => world.call(ann, "POST", "/v1/products/search", { query: "socks" })));
    expect(answers.map(({ status }) => status).toSorted()).toEqual([...Array.from({ length: 40 }, () => 200), 429]);
    expect((await world.call(ben, "POST", "/v1/products/search", { query: "socks" })).status).toBe(200);
    world.time.ahead += 61_000;
    expect((await world.call(ann, "POST", "/v1/products/search", { query: "socks" })).status).toBe(200);
  });

  it("goes on for the others when somebody's part of the database is broken", async () => {
    const world = await openWorld();
    const [ann, ben] = [await world.signUp(ANN), await world.signUp(BEN)];
    const [person] = await world.database.query("SELECT person_id FROM browsernet_people.sessions ORDER BY created_at LIMIT 1");
    const { person_id: id } = z.object({ person_id: z.string() }).parse(person);
    await world.database.query(`UPDATE person_${id}.kept SET body = 'v1.broken' WHERE name = 'texts'`);
    await world.restart();
    expect((await world.call(ben, "GET", "/v1/texts")).status).toBe(200);
    expect(await world.call(ann, "GET", "/v1/texts")).toMatchObject({ status: 503, body: { error: { code: "UNAVAILABLE" } } });
    world.photon.receive("wool socks", { from: BEN });
    await until(() => expect(world.photon.textsTo(BEN).at(-1)).toMatch(/Merino|Shop/));
    expect(world.reports.join()).toContain("could not open somebody's account");

    // What is broken must not keep anybody from leaving.
    expect((await world.call(ann, "GET", "/v1/app")).status).toBe(200);
    expect(await world.account(ann)).toMatchObject({ phone: "+1 ... 0111", underWay: null });
    expect((await world.call(ann, "POST", "/v1/account/sign-out-elsewhere", {})).status).toBe(200);
    expect((await world.call(ann, "POST", "/v1/account/delete", {})).status).toBe(200);
    expect((await world.call(ann, "GET", "/v1/account")).status).toBe(401);
    expect(world.photon.seats.map(({ handle }) => handle)).toEqual([BEN]);
    await world.signUp(ANN);
  });

  it("opens somebody's space by itself once the database works again", async () => {
    const { database, faults } = faulty(await openPglite());
    const world = await openWorld({ database, retryMs: 20 });
    await world.signUp(ANN);
    faults.push(...Array.from({ length: 3 }, () => ({ statement: /SELECT body FROM kept/, parameters: /"agents"/ })));
    await world.restart();
    // Nobody opens the console or uses an agent. She only texts.
    await world.getsAnswer(ANN);
    expect(faults).toEqual([]);
    expect(world.reports.filter((report) => report.startsWith("could not open somebody's account"))).toHaveLength(3);
  });

  it("does not take play money for real money, or the other way round", async () => {
    const world = await openWorld();
    const ann = await world.signUp(ANN);
    await expect(world.restart({ playMoney: false })).rejects.toThrow("These accounts are for play money.");
    await world.restart();
    expect((await world.call(ann, "GET", "/v1/app")).body).toMatchObject({ mode: "play" });
  });

  it("answers what came in while it was not running", async () => {
    const world = await openWorld();
    await world.signUp(ANN);
    await world.signUp(BEN);
    const before = [world.photon.textsTo(ANN).length, world.photon.textsTo(BEN).length];
    await world.running().close();
    world.photon.receive("help", { from: ANN });
    world.photon.receive("help", { from: BEN });
    await world.restart();
    await until(() => expect([world.photon.textsTo(ANN).length, world.photon.textsTo(BEN).length]).toEqual(before.map((count) => count + 1)));
    expect(world.photon.textsTo(ANN).at(-1)).toContain("Text me what you want");
  });
});

describe("what is in the database", () => {
  it("is of no use without the key: no phone number, token, code, text or address of theirs", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const key = await agentKey(world, session, "Secret agent name");
    const invitation = await world.invite();
    await world.connectShop(session);
    world.photon.receive("a birthday present", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toContain("Buy it?"));

    const tables = z.array(z.object({ name: z.string() })).parse(await world.database.query("SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')"));
    expect(tables.length).toBeGreaterThan(6);
    const dump = async (skip: RegExp): Promise<string> => {
      const rows = await Promise.all(tables.filter(({ name }) => !skip.test(name)).map(({ name }) => world.database.query(`SELECT * FROM ${name}`)));
      return JSON.stringify(rows);
    };
    const everything = await dump(/^$/);
    for (const secret of [ANN, ANN.slice(2), session, key, invitation, invitation.replaceAll("-", ""), "registered-token-1", "refresh-token-1", "Secret agent name", "Welcome to BrowserNet"]) expect(everything).not.toContain(secret);
    // Purchases themselves are not encrypted. They say where something goes and what was asked for.
    const others = await dump(/\.(purchases|audit_events)$/);
    for (const secret of [ADDRESS.street_address, KEY, "birthday"]) expect(others).not.toContain(secret);
  });

  it("does not open with another key, and is not changed by the attempt", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    await world.running().close();
    await expect(world.restart({ key: new Secret(newVaultKey()) })).rejects.toThrow("cannot be opened with this secret key");
    await world.restart();
    expect((await world.account(session)).phone).toBe("+1 ... 0111");
  });
});

describe("deleting an account", () => {
  it("deletes everything of theirs, and nothing of anybody else's", async () => {
    const world = await openWorld();
    const [ann, ben] = [await world.signUp(ANN), await world.signUp(BEN)];
    const other = await world.signIn(ANN);
    const key = await agentKey(world, ann);
    await world.connectShop(ann);
    await askFor(world, key);
    expect((await world.call(ann, "POST", "/v1/account/delete", {})).status).toBe(200);
    for (const credential of [ann, other, key]) expect((await world.call(credential, "GET", "/v1/purchases")).status).toBe(401);
    expect(world.photon.seats.map(({ handle }) => handle)).toEqual([BEN]);
    const areas = await world.database.query("SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 'person_%'");
    expect(areas).toHaveLength(1);
    expect(await world.database.query("SELECT * FROM browsernet_people.people")).toHaveLength(1);
    expect(await world.database.query("SELECT * FROM browsernet_people.seats")).toEqual([]);
    expect(await world.texts(ben)).toHaveLength(1);

    const heard = world.photon.textsTo(ANN).length;
    world.photon.receive("wool socks", { from: ANN });
    world.photon.receive("help", { from: BEN });
    await until(() => expect(world.photon.textsTo(BEN).at(-1)).toContain("Text me what you want"));
    expect(world.photon.textsTo(ANN)).toHaveLength(heard);

    // Somebody who comes back is new.
    const again = await world.signUp(ANN);
    expect((await world.call(again, "GET", "/v1/purchases")).body).toEqual([]);
    expect(await world.texts(again)).toHaveLength(1);
  });

  it("says first what is still under way, and happens once when asked twice", async () => {
    const world = await openWorld({ playMoney: false });
    const ann = await world.signUp(ANN);
    await world.connectShop(ann);
    const { id, quoteHash } = await askFor(world, await agentKey(world, ann));
    await world.call(ann, "POST", `/v1/purchases/${id}/approve`, { quoteHash });
    expect((await leaves(world, ann, id, ["awaiting_approval", "approved", "paying"])).state).toBe("handed_off");
    expect((await world.account(ann)).underWay).toBe(1);
    const answers = await Promise.all([world.call(ann, "POST", "/v1/account/delete", {}), world.call(ann, "POST", "/v1/account/delete", {})]);
    expect(answers.map(({ status }) => status).toSorted()).toEqual([200, 401]);
    expect(world.reports).toEqual([]);
  });

  it("gives the place at Photon back later when Photon does not answer now", async () => {
    const world = await openWorld();
    const ann = await world.signUp(ANN);
    world.photon.permissions.delete("platforms:write");
    expect((await world.call(ann, "POST", "/v1/account/delete", {})).status).toBe(200);
    expect(world.photon.seats).toHaveLength(1);
    world.photon.permissions.add("platforms:write");
    await world.ask(CAT);
    await until(() => expect(world.photon.seats).toEqual([]));
  });

  it("gives a place back that Photon only gave while the account was deleted", async () => {
    const world = await openWorld();
    const ann = await world.signUp(ANN);
    world.time.ahead += 60_000;
    world.photon.seats = [];
    world.photon.failures.push({ status: 403, code: "SHARED_LINE_NOT_ASSIGNED" });
    const place = gate();
    let requests = 0;
    world.photon.waitFor = async (method, path) => {
      if (method !== "POST" || !path.endsWith("/assignments")) return;
      requests += 1;
      await place.opened;
    };
    // Anybody can have this happen who knows the number.
    await world.ask(ANN);
    await until(() => expect(requests).toBe(1));
    expect((await world.call(ann, "POST", "/v1/account/delete", {})).status).toBe(200);
    place.open();
    await until(() => expect(world.photon.seats).toHaveLength(1));
    await until(async () => {
      await world.ask(CAT);
      expect(world.photon.seats).toEqual([]);
    });
  });

  it("leaves everything as it was when the database fails half way", async () => {
    const { database, faults } = faulty(await openPglite());
    const world = await openWorld({ database });
    const ann = await world.signUp(ANN);
    faults.push({ statement: /DROP SCHEMA/ });
    expect((await world.call(ann, "POST", "/v1/account/delete", {})).status).toBe(500);
    // Her phone is answered again without anybody asking the console for something.
    await world.getsAnswer(ANN);
    // Whatever clears up places must not take hers.
    await world.ask(CAT);
    expect((await world.account(ann)).phone).toBe("+1 ... 0111");
    await world.getsAnswer(ANN);
    expect(world.photon.seats.map(({ handle }) => handle)).toEqual([ANN]);
    expect((await world.call(ann, "POST", "/v1/account/delete", {})).status).toBe(200);
    expect(world.photon.seats).toEqual([]);
  });
});

describe("a BrowserNet on the internet", () => {
  const PUBLIC = "https://browsernet.example";

  it("names its public address to people and agents, and lets an app in from there", async () => {
    const world = await openWorld({ publicUrl: PUBLIC });
    const port = Number(new URL(world.running().apiUrl).port);
    const from = (path: string, { headers = {}, method, body }: { headers?: Record<string, string>; method?: string; body?: string } = {}) => rawRequest(port, path, { host: "browsernet.example", ...headers }, method, body);

    const session = await world.signUp(ANN);
    // Phones fill in a code only on the page that it names.
    await world.signIn(ANN);
    expect(world.photon.textsTo(ANN).filter((text) => /^\d{8} is your/.test(text))).toEqual([expect.stringMatching(/\n\n@browsernet\.example #\d{8}$/), expect.stringMatching(/\n\n@browsernet\.example #\d{8}$/)]);
    expect((await world.call(session, "GET", "/v1/app")).body).toMatchObject({ mcpUrl: `${PUBLIC}/mcp`, stdio: null });

    const refused = await from("/mcp", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect([refused.status, refused.headers["www-authenticate"]]).toEqual([401, `Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp", scope="purchases"`]);
    expect(JSON.parse((await from("/.well-known/oauth-protected-resource/mcp")).body)).toMatchObject({ resource: `${PUBLIC}/mcp`, authorization_servers: [PUBLIC] });
    const metadata = JSON.parse((await from("/.well-known/oauth-authorization-server")).body) as Record<string, unknown>;
    expect(metadata).toMatchObject({ issuer: PUBLIC, authorization_endpoint: `${PUBLIC}/oauth/authorize`, token_endpoint: `${PUBLIC}/oauth/token` });

    // As the Claude app does it, whose servers get the answer.
    const returnTo = "https://claude.ai/api/mcp/auth_callback";
    const json = { "content-type": "application/json" };
    const client = z.object({ client_id: z.string() }).parse(JSON.parse((await from("/oauth/register", { method: "POST", headers: json, body: JSON.stringify({ client_name: "Claude", redirect_uris: [returnTo] }) })).body)).client_id;
    const verifier = randomBytes(32).toString("base64url");
    const query = (resource: string) => new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: returnTo, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "s", resource });
    const page = (await from(`/oauth/authorize?${query(`${PUBLIC}/mcp`).toString()}`)).headers.location ?? "";
    expect(page).toMatch(/^https:\/\/browsernet\.example\/connect\/[\w-]+$/);
    expect((await from(`/oauth/authorize?${query("http://localhost/mcp").toString()}`)).status).toBe(400);

    // Other addresses that apps try first.
    for (const path of ["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server/mcp"]) expect((await from(path)).status, path).toBe(404);

    const answered = z.object({ returnTo: z.string() }).parse((await world.call(session, "POST", `/v1/connect-requests/${page.split("/").at(-1)}/approve`, { name: "Claude" })).body);
    const back = new URL(answered.returnTo);
    expect([back.origin, back.searchParams.get("iss")]).toEqual(["https://claude.ai", PUBLIC]);
    const form = new URLSearchParams({ grant_type: "authorization_code", client_id: client, code: back.searchParams.get("code") ?? "", redirect_uri: returnTo, code_verifier: verifier, resource: `${PUBLIC}/mcp` });
    const tokens = z.object({ access_token: z.string() }).parse(JSON.parse((await from("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString() })).body));
    // A phone can open this one.
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toMatch(/^Claude can shop for you now\.[^\n]*disconnect it on this page:\nhttps:\/\/browsernet\.example\/connections$/));
    const list = (headers: Record<string, string>) => from("/mcp", { method: "POST", headers: { ...json, accept: "application/json, text/event-stream", authorization: `Bearer ${tokens.access_token}`, ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    const listed = await list({});
    expect(JSON.parse(listed.body)).toMatchObject({ result: { tools: expect.arrayContaining([expect.objectContaining({ name: "request_purchase" })]) } });

    // The apps' own servers may say where they come from. Other websites still have no business here.
    expect((await list({ origin: "https://claude.ai" })).status).toBe(200);
    for (const origin of ["https://evil.test", "https://claude.ai.evil.test", "http://claude.ai", "null"]) expect((await list({ origin })).status, origin).toBe(403);

    for (const host of ["browsernet.example.evil.test", "browsernet.example:8443", "evil.test"]) expect((await from("/healthz", { headers: { host } })).status, host).toBe(421);
  });
});
