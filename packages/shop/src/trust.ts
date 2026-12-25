import { Resolver } from "node:dns/promises";
import { type StoreRecord, untilAborted } from "@browsernet/contracts";
import { getDomain } from "tldts";
import { z } from "zod";
import { readable } from "./readable.ts";
import type { ShopClient } from "./client.ts";
import type { DomainAges } from "./domain-ages.ts";
import { namedSite, siteHost } from "./store-domain.ts";

const DAY_MS = 86_400_000;
/** Shops that take the money and vanish rarely live this long. */
const MIN_AGE_MS = 2 * 365 * DAY_MS;
const MIN_RATINGS = 20;
/** Of five. */
const MIN_VALUE = 3.8;
/** No store has more for one item, so a higher number is a mistake or a lie. */
const MAX_RATINGS = 10_000_000;
/** Two items with the same few ratings are chance. With more than this, they show the same ones. */
const MAX_BY_CHANCE = 4;

const PLACE = "(?:[a-z]{2}|usa|global|intl?|[a-z]{2}-[a-z]{2})";
const SELLS = "(?:(?:e-?|web-?|online-?)?(?:shop|store)|stores|online|checkout|buy|orders?|outlet|merch)";
/** What stores call the part of their site that sells, such as `shop.` or `us-store.`. */
const SHOP_PART = new RegExp(`^(?:${PLACE}|(?:${PLACE}-?)?${SELLS}(?:-?${PLACE})?)$`);
/** Anybody gets a name below thousands of domains from these for nothing, and no public list has those domains. */
const HANDS_OUT_NAMES = /(?:^|\.)(?:afraid\.org|changeip\.(?:com|org)|dnsexit\.com)\.?$/i;
const DNS_TIMEOUT_MS = 3_000;

const TRUSTED_TTL_MS = 7 * DAY_MS;
const REFUSED_TTL_MS = DAY_MS;
/** For a check that did not work. Long enough that a search does not ask again for every item. */
const FAILED_TTL_MS = 30_000;
const CHECK_TIMEOUT_MS = 12_000;
const MAX_KNOWN = 5_000;
/** At the same time, for everybody together. */
const MAX_CHECKS = 6;
/** Two different looks at what a store sells. One shows ten items at most, and small stores have few ratings on each. */
const SAMPLES = ["best seller", "new"];

const RatedSchema = z
  .object({ value: z.number().min(0), scale_max: z.number().positive(), count: z.number().int().min(0).max(MAX_RATINGS) })
  .refine(({ value, scale_max }) => value <= scale_max);
const SampleSchema = z.object({
  products: readable(z.object({ variants: readable(z.object({ seller_product_id: z.string().optional(), id: z.string(), seller: z.object({ domain: z.string() }), rating: RatedSchema.nullish().catch(null) })) })),
});

export interface Seller {
  /** The name that Shopify gave the store. */
  domain: string;
  /** The store's own site. */
  url?: string | null | undefined;
}

export type Verdict =
  | { kind: "trusted"; record: StoreRecord }
  /** `reason` is a full sentence for the owner. */
  | { kind: "refused"; reason: string }
  /** It could not be found out. That says nothing against the store, but is no reason to trust it either. */
  | { kind: "unknown"; reason: string };

/** Whether BrowserNet lets anybody buy at a store. */
export interface StoreTrust {
  /** Somebody who is buying goes before everybody who is only looking. */
  check(seller: Seller, signal: AbortSignal, isBuying?: boolean): Promise<Verdict>;
}

/** A check that is wanted, running or done. */
interface Look {
  until: number;
  verdict: Promise<Verdict>;
  /** How many wait for it. */
  wanted: number;
  isBuying: boolean;
}

export interface StoreTrustOptions {
  client: ShopClient;
  market: { country: string; currency: string };
  ages: DomainAges;
  /** Stores that the operator wants nothing to do with, by their site or their name at Shopify. */
  blocked?: readonly string[];
  /** Who runs the names of a domain. Only tests change it. */
  nameservers?: (site: string) => Promise<string[]>;
  clock?: () => number;
}

const refused = (reason: string): Verdict => ({ kind: "refused", reason });
const UNKNOWN: Verdict = { kind: "unknown", reason: "BrowserNet could not check this store just now. Try again in a moment." };

const askNameservers = (site: string): Promise<string[]> => new Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 }).resolveNs(site);

/**
 * Shop lists almost any store and says nothing about them, so BrowserNet asks for two things: a site of its own
 * whose domain has existed for years, which only the registry can say, and good ratings of what this store itself
 * sells. The rating of a product is worth nothing here, because it is for everybody who sells it, and a store that
 * was opened yesterday inherits it. Shopify does not say where a store's own ratings come from, so they could be
 * the store's own work, and never make up for a young domain.
 */
export function createStoreTrust({ client, market, ages, blocked = [], nameservers = askNameservers, clock = Date.now }: StoreTrustOptions): StoreTrust {
  const known = new Map<string, Look>();
  const isBlocked = new Set(
    blocked.map((name) => {
      const site = namedSite(name);
      if (site === null) throw new Error(`"${name}" is not the website of a store`);
      return site;
    }),
  );
  const queue: { look: Look; begin(): Promise<unknown>; drop(): void }[] = [];
  let running = 0;

  function startNext(): void {
    while (running < MAX_CHECKS) {
      const first = queue.findIndex(({ look }) => look.isBuying && look.wanted > 0);
      const [next] = queue.splice(Math.max(first, 0), 1);
      if (next === undefined) return;
      if (next.look.wanted === 0) {
        next.drop();
        continue;
      }
      running += 1;
      void next.begin().finally(() => {
        running -= 1;
        startNext();
      });
    }
  }

  /** Null when Shop shows nothing at all of this store, which says nothing about it. */
  async function ratingsOf(domain: string, signal: AbortSignal): Promise<StoreRecord["ratings"] | null> {
    let isSeen = false;
    const counted = new Map<string, { count: number; value: number }>();
    for (const query of SAMPLES) {
      const answer = await client.call(
        "search_catalog",
        { catalog: { query, context: { address_country: market.country, currency: market.currency }, filters: { shops: [domain], ships_to: { country: market.country } }, pagination: { limit: 10 } } },
        { signal },
      );
      for (const { id, seller_product_id: item = id, seller, rating } of SampleSchema.parse(answer).products.flatMap(({ variants }) => variants)) {
        if (seller.domain !== domain) continue;
        isSeen = true;
        if (rating == null) continue;
        // Every variant of an item has the same ratings.
        if ((counted.get(item)?.count ?? 0) < rating.count) counted.set(item, { count: rating.count, value: (rating.value / rating.scale_max) * 5 });
      }
      // Some stores show the ratings of one item at several others.
      const rated = [...new Map([...counted].map(([item, { count, value }]) => [count > MAX_BY_CHANCE ? `${count} of ${value}` : item, { count, value }])).values()];
      const count = rated.reduce((sum, one) => sum + one.count, 0);
      if (query === SAMPLES.at(-1) && !isSeen) return null;
      if (count >= MIN_RATINGS || query === SAMPLES.at(-1)) {
        const total = rated.reduce((sum, one) => sum + one.count * one.value, 0);
        return { count, value: count === 0 ? 0 : Math.round((total / count) * 10) / 10 };
      }
    }
    return null;
  }

  /** Whether a name such as `shop.merino.example` can only be given by whoever has `merino.example`. */
  async function isOwnPart(host: string, site: string): Promise<boolean> {
    if (host === site) return true;
    return SHOP_PART.test(host.slice(0, -site.length - 1)) && !(await nameservers(site)).some((server) => HANDS_OUT_NAMES.test(server));
  }

  async function look(domain: string, host: string | null): Promise<Verdict> {
    // A store without a site of its own could be a minute old. Names that a provider hands out below its own count as such.
    const site = host === null ? null : getDomain(host, { allowPrivateDomains: true });
    if (host === null || site === null || site.endsWith(".myshopify.com")) return refused("This store has no website of its own, so BrowserNet cannot tell who is behind it.");
    if (isBlocked.has(site) || isBlocked.has(host) || isBlocked.has(domain)) return refused("BrowserNet does not buy from this store.");
    if (!(await isOwnPart(host, site))) return refused("This store's website is only a part of somebody else's, so BrowserNet cannot tell who is behind it.");
    const registeredAt = await ages(site);
    if (registeredAt === null) return refused("BrowserNet could not find out how long this store has existed.");
    if (clock() - registeredAt < MIN_AGE_MS) return refused("This store's website is less than two years old, which is too new for BrowserNet to trust it.");
    const ratings = await ratingsOf(domain, AbortSignal.timeout(CHECK_TIMEOUT_MS));
    if (ratings === null) return UNKNOWN;
    if (ratings.count < MIN_RATINGS) return refused("What this store sells has too few ratings for BrowserNet to trust it.");
    if (ratings.value < MIN_VALUE) return refused(`What this store sells is rated with only ${ratings.value} of 5.`);
    return { kind: "trusted", record: { site: host, since: new Date(registeredAt).toISOString(), ratings } };
  }

  function begin(key: string, domain: string, host: string | null): Look {
    let settle: (verdict: Verdict) => void = () => undefined;
    const verdict = new Promise<Verdict>((resolve) => void (settle = resolve));
    const next: Look = { until: Number.POSITIVE_INFINITY, verdict, wanted: 0, isBuying: false };
    known.delete(key);
    known.set(key, next);
    for (const oldest of known.keys()) {
      if (known.size <= MAX_KNOWN) break;
      known.delete(oldest);
    }
    queue.push({
      look: next,
      async begin() {
        const found = await look(domain, host).catch(() => UNKNOWN);
        next.until = clock() + (found.kind === "trusted" ? TRUSTED_TTL_MS : found.kind === "refused" ? REFUSED_TTL_MS : FAILED_TTL_MS);
        settle(found);
      },
      drop() {
        if (known.get(key) === next) known.delete(key);
        settle(UNKNOWN);
      },
    });
    return next;
  }

  return {
    async check({ domain, url }, signal, isBuying = false) {
      const host = siteHost(url);
      // The site belongs to the key, because a store that moves to another one has to be looked at again.
      const key = `${domain} ${host ?? ""}`;
      const before = known.get(key);
      const mine = before !== undefined && before.until > clock() ? before : begin(key, domain, host);
      mine.wanted += 1;
      mine.isBuying ||= isBuying;
      startNext();
      try {
        // Whoever gives up does not take the answer away from others who wait for it.
        return await untilAborted(mine.verdict, signal);
      } finally {
        mine.wanted -= 1;
      }
    },
  };
}
