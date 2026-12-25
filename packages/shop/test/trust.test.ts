import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDomainAges, createShopCatalog, createShopClient, createStoreTrust, type DomainAges, type StoreTrustOptions } from "../src/index.ts";
import { FakeShop, PRODUCT, product, SITE, STORE } from "./fake-shop.ts";

const market = { country: "US", currency: "USD" };
const signal = new AbortController().signal;
const NOW = Date.parse("2026-12-24T12:00:00Z");
const OLD = async (): Promise<number> => Date.parse("2017-03-30T00:00:00Z");
let shop: FakeShop;
beforeEach(async () => void (shop = await new FakeShop().start()));
afterEach(() => shop.stop());

type Rating = { value: number; scale_max: number; count: number } | null;
/** An item as Shop shows it. `inherited` is the rating that everybody who sells it shares. */
function item(name: string, { store = STORE, site = SITE, rating = { value: 4.7, scale_max: 5, count: 342 }, inherited = null }: { store?: string; site?: string; rating?: Rating; inherited?: Rating } = {}) {
  const base = product();
  const [variant] = base["variants"] as Record<string, unknown>[];
  const sku = `gid://shopify/ProductVariant/${[...name].reduce((sum, letter) => sum * 31 + letter.charCodeAt(0), 7) % 1e12}`;
  return { ...base, id: name, title: name, rating: inherited, variants: [{ ...variant, id: sku, seller_product_id: `gid://shopify/Product/${name}`, url: `${site}/products/${name}`, rating, seller: { name, url: site, domain: store } }] };
}

function trust(options: Partial<StoreTrustOptions> = {}) {
  return createStoreTrust({ client: createShopClient({ url: shop.url }), market, ages: OLD, clock: () => NOW, ...options });
}
const seller = { domain: STORE, url: SITE };

describe("a store", () => {
  it("is trusted with a site that is years old and good ratings of its own", async () => {
    shop.products = [item("socks", { rating: { value: 4.8, scale_max: 5, count: 300 } }), item("hat", { rating: { value: 4.2, scale_max: 5, count: 100 } })];
    expect(await trust().check(seller, signal)).toEqual({ kind: "trusted", record: { site: "merino.example", since: "2017-03-30T00:00:00.000Z", ratings: { count: 400, value: 4.7 } } });
    // Nobody is signed in for this, and only this store is asked about.
    expect(shop.received).toEqual([expect.objectContaining({ token: null, args: { catalog: expect.objectContaining({ filters: { shops: [STORE], ships_to: { country: "US" } } }) } })]);
  });

  it("is refused when it only has the ratings that everybody has who sells the product", async () => {
    shop.products = [item("headset", { rating: null, inherited: { value: 4.9, scale_max: 5, count: 2_758 } })];
    expect(await trust().check(seller, signal)).toEqual({ kind: "refused", reason: "What this store sells has too few ratings for BrowserNet to trust it." });
  });

  it("is refused when it counts one item many times, or has the ratings of another store", async () => {
    const same = item("socks", { rating: { value: 5, scale_max: 5, count: 9 } });
    const [variant] = same.variants;
    shop.products = [{ ...same, variants: [variant, { ...variant, id: "gid://shopify/ProductVariant/2" }, { ...variant, id: "gid://shopify/ProductVariant/3" }] }, item("other", { store: "other.myshopify.com" })] as typeof shop.products;
    expect((await trust().check(seller, signal)).kind).toBe("refused");
  });

  it.each([
    ["a young site", { ages: async () => Date.parse("2026-06-28T00:00:00Z") }, seller, "less than two years old"],
    ["a site that nobody can date", { ages: async () => null }, seller, "how long this store has existed"],
    ["no site of its own", {}, { domain: STORE, url: `https://${STORE}` }, "no website of its own"],
    ["no site at all", {}, { domain: STORE, url: null }, "no website of its own"],
    ["a site that is not protected", {}, { domain: STORE, url: "http://merino.example" }, "no website of its own"],
    ["an address made of numbers", {}, { domain: STORE, url: "https://203.0.113.7" }, "no website of its own"],
    ["a place on the operator's list", { blocked: ["www.Merino.example"] }, seller, "does not buy from this store"],
    ["its name at Shopify on that list", { blocked: [STORE] }, seller, "does not buy from this store"],
  ] satisfies [string, Partial<StoreTrustOptions>, { domain: string; url: string | null }, string][])("is refused with %s, and Shop is not even asked", async (_, options, who, reason) => {
    expect(await trust(options).check(who, signal)).toEqual({ kind: "refused", reason: expect.stringContaining(reason) });
    expect(shop.received).toEqual([]);
  });

  it("is refused with bad ratings", async () => {
    shop.products = [item("socks", { rating: { value: 2.9, scale_max: 5, count: 400 } })];
    expect(await trust().check(seller, signal)).toEqual({ kind: "refused", reason: "What this store sells is rated with only 2.9 of 5." });
  });

  it("is dated by its own domain, and not by that of a provider that hands out names", async () => {
    const ages = vi.fn<DomainAges>(OLD);
    const checks = trust({ ages });
    for (const url of ["https://merino.example/", "https://merino.co.uk", "https://new-shop.github.io", "https://new-shop.uk.com"]) await checks.check({ domain: STORE, url }, signal);
    expect(ages.mock.calls.flat()).toEqual(["merino.example", "merino.co.uk", "new-shop.github.io", "new-shop.uk.com"]);
  });

  it("can have its shop on a part of its own site, and not on a part of somebody else's", async () => {
    shop.products = [item("socks")];
    const nameservers = async (site: string) => (site === "mooo.com" ? ["ns1.afraid.org", "ns2.afraid.org"] : ["ns1.dns.example"]);
    const kinds = async (...hosts: string[]) => Promise.all(hosts.map(async (host) => (await trust({ nameservers }).check({ domain: STORE, url: `https://${host}` }, signal)).kind));
    expect(await kinds("shop.merino.example", "us.merino.example", "usshop.merino.example", "checkout-us.merino.example", "www.merino.example", "merino.example.", "merch.merino.example", "eshop.merino.example", "webshop.merino.example", "en-us.merino.example", "global.merino.example", "online.merino.example")).toEqual(Array.from({ length: 12 }, () => "trusted"));
    expect(await kinds("headset-sale.merino.example", "shop.mooo.com", "sale.mooo.com", "a.shop.merino.example")).toEqual(Array.from({ length: 4 }, () => "refused"));
    expect(await trust({ nameservers }).check({ domain: STORE, url: "https://shop.merino.example" }, signal)).toMatchObject({ record: { site: "shop.merino.example" } });
    expect((await trust({ nameservers: () => Promise.reject(new Error("down")) }).check({ domain: STORE, url: "https://shop.merino.example" }, signal)).kind).toBe("unknown");
  });

  it("gains nothing from ratings that cannot be, or that it shows at many items", async () => {
    const odd = (rating: Rating) => item(JSON.stringify(rating), { rating });
    for (const products of [
      [odd({ value: 4.9, scale_max: 1, count: 400 })],
      [odd({ value: 5_000, scale_max: 5, count: 30 })],
      [odd({ value: -3, scale_max: 5, count: 30 })],
      [odd({ value: 5, scale_max: 5, count: Number.MAX_SAFE_INTEGER })],
      ["a", "b", "c", "d"].map((name) => item(name, { rating: { value: 4.8, scale_max: 5, count: 9 } })),
    ]) {
      shop.products = products as typeof shop.products;
      expect(await trust().check(seller, signal), JSON.stringify(products[0]?.variants)).toMatchObject({ kind: "refused", reason: expect.stringContaining("too few ratings") });
    }
    shop.products = [item("a", { rating: { value: 4.8, scale_max: 5, count: 1 } }), item("b", { rating: { value: 2, scale_max: 2, count: 30 } }), item("c", { rating: { value: 90, scale_max: 1, count: 30 } })];
    expect(await trust().check(seller, signal)).toMatchObject({ record: { ratings: { count: 31, value: 5 } } });
  });

  it("is on the operator's list however that is written, and a word that is no site is refused", async () => {
    for (const blocked of ["https://Merino.example/", "merino.example/sale", " http://www.merino.example ", "merino.example."]) {
      for (const url of [SITE, "https://shop.merino.example", "https://merino.example./"]) expect(await trust({ blocked: [blocked] }).check({ domain: STORE, url }, signal), blocked).toMatchObject({ kind: "refused", reason: "BrowserNet does not buy from this store." });
    }
    expect(await trust({ blocked: ["müller.example"] }).check({ domain: STORE, url: "https://xn--mller-kva.example" }, signal)).toMatchObject({ kind: "refused" });
    expect(() => trust({ blocked: ["merino"] })).toThrow('"merino" is not the website of a store');
  });

  it("is looked at once for everybody, and again after a while or when its site changes", async () => {
    let now = NOW;
    const ages = vi.fn<DomainAges>(OLD);
    const checks = trust({ ages, clock: () => now });
    await Promise.all([checks.check(seller, signal), checks.check(seller, signal)]);
    await checks.check(seller, signal);
    expect(ages).toHaveBeenCalledTimes(1);
    await checks.check({ ...seller, url: "https://moved.example" }, signal);
    expect(ages).toHaveBeenCalledTimes(2);
    now += 8 * 86_400_000;
    await checks.check(seller, signal);
    expect(ages).toHaveBeenCalledTimes(3);
  });

  it("is neither trusted nor refused for long when it could not be checked", async () => {
    let now = NOW;
    const ages = vi.fn<DomainAges>(OLD).mockRejectedValueOnce(new Error("down"));
    const checks = trust({ ages, clock: () => now });
    expect((await checks.check(seller, signal)).kind).toBe("unknown");
    now += 31_000;
    expect((await checks.check(seller, signal)).kind).toBe("trusted");
  });

  it("is not refused for a day because Shop once showed nothing at all of it", async () => {
    shop.products = [item("socks")];
    let now = NOW;
    const checks = trust({ clock: () => now });
    shop.override = ({ tool }) => (tool === "search_catalog" ? { body: { jsonrpc: "2.0", id: 1, result: { structuredContent: { products: [], messages: [] } } } } : undefined);
    expect((await checks.check(seller, signal)).kind).toBe("unknown");
    shop.override = () => undefined;
    now += 60_000;
    expect((await checks.check(seller, signal)).kind).toBe("trusted");
  });

  it("is still checked for others when whoever asked first gives up", async () => {
    let answer = (_: number): void => undefined;
    const checks = trust({ ages: () => new Promise((resolve) => void (answer = resolve)) });
    const stop = new AbortController();
    const [first, second] = [checks.check(seller, stop.signal), checks.check(seller, signal)];
    stop.abort(new Error("gave up"));
    await expect(first).rejects.toThrow("gave up");
    answer(await OLD());
    expect((await second).kind).toBe("trusted");
  });

  it("does not have to wait for checks that nobody wants any more, and somebody who buys goes first", async () => {
    const asked: string[] = [];
    let answer = (): void => undefined;
    const isAnswered = new Promise<void>((resolve) => (answer = resolve));
    const checks = trust({ ages: (site) => (asked.push(site), isAnswered.then(OLD)) });
    const at = (name: string) => ({ domain: STORE, url: `https://${name}.example` });
    const [stop, patient] = [new AbortController(), new AbortController().signal];
    const search = Array.from({ length: 30 }, (_, i) => checks.check(at(`s${i}`), stop.signal).catch(() => null));
    const other = checks.check(at("other"), patient);
    const purchase = checks.check(at("purchase"), patient, true);
    await vi.waitFor(() => expect(asked).toEqual(["s0.example", "s1.example", "s2.example", "s3.example", "s4.example", "s5.example"]));
    stop.abort(new Error("The agent has hung up"));
    await Promise.all(search);
    answer();
    expect([(await purchase).kind, (await other).kind]).toEqual(["trusted", "trusted"]);
    expect(asked.slice(6)).toEqual(["purchase.example", "other.example"]);
    // What was dropped is not taken for an answer.
    expect((await checks.check(at("s20"), patient)).kind).toBe("trusted");
  });
});

describe("a search", () => {
  const YOUNG = "https://young.example";
  const ages: DomainAges = async (site) => (site === "young.example" ? Date.parse("2026-06-28T00:00:00Z") : OLD());
  const catalog = (options: Partial<StoreTrustOptions> = {}) => createShopCatalog({ client: createShopClient({ url: shop.url }), market, trust: trust({ ages, ...options }) });
  const young = (name: string) => item(name, { store: "young.myshopify.com", site: YOUNG });
  /** One page after the other for a search, and everything that the store has for a check. */
  function pages(...all: ReturnType<typeof item>[][]): void {
    shop.override = ({ args }) => {
      const { filters, pagination } = args["catalog"] as { filters: { shops?: string[] }; pagination: { cursor?: string } };
      if (filters.shops !== undefined) return undefined;
      const at = Number(pagination.cursor ?? 0);
      return { body: { jsonrpc: "2.0", id: 1, result: { structuredContent: { products: all[at] ?? [], pagination: { has_next_page: at + 1 < all.length, cursor: String(at + 1) }, messages: [] } } } };
    };
  }

  it("leaves out stores that are not trusted, says so, and shows why it trusts the others", async () => {
    pages([young("cheap headset"), item("good headset")]);
    const { products, notices } = await catalog().search({ query: "headset" }, signal);
    expect(products.map(({ title }) => title)).toEqual(["good headset"]);
    expect(products[0]?.offers[0]?.store).toEqual({ site: "merino.example", since: "2017-03-30T00:00:00.000Z", ratings: { count: 342, value: 4.7 } });
    expect(notices).toEqual([expect.stringContaining("Items from 1 store were left out")]);
    expect(notices.join()).not.toContain("cheap");
  });

  it("does not lead to another site than the one that was looked at", async () => {
    const [one, two] = [item("one"), item("two")];
    pages([{ ...two, variants: two.variants.map((variant) => ({ ...variant, url: "https://evil.example/two", seller: { ...variant.seller, url: "https://evil.example" } })) }, one]);
    const { products } = await catalog().search({ query: "socks" }, signal);
    expect(products.map(({ offers }) => offers[0]?.url)).toEqual([null, `${SITE}/products/one`]);
  });

  it("does not look at any number of stores for one page", async () => {
    const asked: string[] = [];
    pages(Array.from({ length: 50 }, (_, i) => item(`item ${i}`, { store: `store-${i}.myshopify.com`, site: `https://store-${i}.example` })));
    await catalog({ ages: async (site) => (asked.push(site), Date.parse("2026-06-28")) }).search({ query: "socks" }, signal);
    expect(asked).toHaveLength(40);
  });

  it("looks on the next pages when most of one is left out, and stops after a few", async () => {
    pages([young("a"), young("b")], [young("c"), item("d")], [item("e")], [item("f")]);
    const page = await catalog().search({ query: "headset" }, signal);
    expect(page.products.map(({ title }) => title)).toEqual(["d", "e"]);
    expect(page.nextCursor).toBe("3");
  });

  it("does not say that there is nothing when the stores could not be checked", async () => {
    pages([item("a")]);
    await expect(catalog({ ages: () => Promise.reject(new Error("down")) }).search({ query: "headset" }, signal)).rejects.toMatchObject({ code: "UNAVAILABLE", message: expect.stringContaining("could not check the stores") });
  });

  it("says why there is nothing from a store that was asked for by name", async () => {
    shop.products = [young("a")];
    const { products, notices } = await catalog().search({ query: "headset", merchantId: "young.myshopify.com" }, signal);
    expect([products, notices[0]]).toEqual([[], expect.stringContaining("less than two years old")]);
    shop.products = [{ ...young("a"), id: PRODUCT }];
    await expect(catalog().lookup({ productId: PRODUCT }, signal)).rejects.toMatchObject({ code: "NOT_FOUND", message: expect.stringContaining("less than two years old") });
  });
});

describe("the age of a domain", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const DIRECTORY = { services: [[["com", "net"], ["http://old.example/", "https://rdap.example/com/"]], [["shop"], ["https://rdap.example/shop"]]] };
  function registry(answers: Record<string, () => Response>) {
    const asked: string[] = [];
    const ages = createDomainAges({
      fetch: async (url) => {
        asked.push(String(url));
        return answers[String(url)]?.() ?? json({}, 404);
      },
    });
    return { ages, asked };
  }
  const events = [{ eventAction: "expiration", eventDate: "2030-01-01T00:00:00Z" }, { eventAction: "registration", eventDate: "2017-03-30T00:00:00Z" }];

  it("comes from the registry of its ending, whose address is asked for once", async () => {
    const { ages, asked } = registry({ "https://data.iana.org/rdap/dns.json": () => json(DIRECTORY), "https://rdap.example/com/domain/merino.com": () => json({ events }), "https://rdap.example/shop/domain/merino.shop": () => json({ events }) });
    expect([await ages("merino.com"), await ages("merino.shop")]).toEqual([Date.parse("2017-03-30"), Date.parse("2017-03-30")]);
    expect(asked).toHaveLength(3);
  });

  it("is not known for other endings, for a domain that nobody has, and when the registry does not say", async () => {
    const { ages } = registry({ "https://data.iana.org/rdap/dns.json": () => json(DIRECTORY), "https://rdap.example/com/domain/silent.com": () => json({ events: [] }) });
    expect([await ages("merino.us"), await ages("nobody.com"), await ages("silent.com")]).toEqual([null, null, null]);
  });

  it("begins anew when somebody else took the domain over after it had run out", async () => {
    const { ages } = registry({ "https://data.iana.org/rdap/dns.json": () => json(DIRECTORY), "https://rdap.example/com/domain/merino.com": () => json({ events: [...events, { eventAction: "reregistration", eventDate: "2026-09-01T00:00:00Z" }, { eventAction: "last changed", eventDate: "2026-12-01T00:00:00Z" }] }) });
    expect(await ages("merino.com")).toBe(Date.parse("2026-09-01"));
  });

  it("is not asked for a while at a registry that keeps failing, so that nobody waits for it", async () => {
    let now = 0;
    const asked: string[] = [];
    const ages = createDomainAges({
      clock: () => now,
      fetch: async (url) => {
        asked.push(String(url));
        return String(url).includes("iana") ? json(DIRECTORY) : String(url).includes("/shop/") ? json({ events }) : json({}, 503);
      },
    });
    for (let i = 0; i < 5; i += 1) await expect(ages(`merino${i}.com`)).rejects.toThrow();
    expect(asked).toHaveLength(4);
    expect(await ages("merino.shop")).toBe(Date.parse("2017-03-30"));
    now += 31_000;
    await expect(ages("merino.com")).rejects.toThrow("503");
  });

  it("is still asked for with yesterday's list of registries when a new one cannot be had", async () => {
    let now = 0;
    let isDown = false;
    const ages = createDomainAges({ clock: () => now, fetch: async (url) => (String(url).includes("iana") ? (isDown ? json({}, 503) : json(DIRECTORY)) : json({ events })) });
    await ages("merino.com");
    isDown = true;
    now += 25 * 3_600_000;
    expect(await ages("nomad.com")).toBe(Date.parse("2017-03-30"));
  });

  it("is asked for again after a failure", async () => {
    let isDown = true;
    const { ages } = registry({ "https://data.iana.org/rdap/dns.json": () => (isDown ? json({}, 503) : json(DIRECTORY)), "https://rdap.example/com/domain/merino.com": () => json({ events }) });
    await expect(ages("merino.com")).rejects.toThrow("503");
    isDown = false;
    expect(await ages("merino.com")).toBe(Date.parse("2017-03-30"));
  });
});
