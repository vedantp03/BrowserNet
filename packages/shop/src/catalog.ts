import {
  CatalogError,
  CurrencySchema,
  MinorUnitsSchema,
  ProductSearchSchema,
  PurchaseRequestSchema,
  type Offer,
  type Product,
  type ProductCatalog,
  type ProductLookup,
} from "@browsernet/contracts";
import { z } from "zod";
import { MessagesSchema, ShopError, type ShopClient } from "./client.ts";
import { readable } from "./readable.ts";
import { isStoreDomain, siteHost } from "./store-domain.ts";
import { decodeEntities, htmlToText, plain, webUrl } from "./text.ts";
import type { StoreTrust, Verdict } from "./trust.ts";

const OptionSchema = z.object({ name: z.string(), label: z.string() });
const MediaSchema = z.object({ type: z.string(), url: z.string() });

export const VariantSchema = z.object({
  id: PurchaseRequestSchema.shape.sku,
  title: z.string().optional().catch(undefined),
  url: z.string().nullish().catch(null),
  price: z.object({ amount: MinorUnitsSchema, currency: CurrencySchema }),
  availability: z.object({ available: z.boolean() }).optional().catch(undefined),
  condition: z.array(z.string()).nullish().catch(null),
  options: readable(OptionSchema),
  media: readable(MediaSchema),
  seller: z.object({ name: z.string(), url: z.string().nullish().catch(null), domain: z.string() }),
  requires: z.object({ selling_plan: z.boolean().optional() }).optional().catch(undefined),
});
export type Variant = z.infer<typeof VariantSchema>;

const ProductDocumentSchema = z.object({
  id: z.string().min(1).max(200),
  title: z.string(),
  description: z.object({ plain: z.string().optional() }).optional().catch(undefined),
  rating: z.object({ value: z.number(), scale_max: z.number(), count: z.number().int() }).nullish().catch(null),
  media: readable(MediaSchema),
  options: readable(z.object({ name: z.string(), values: readable(z.object({ label: z.string(), available: z.boolean().optional(), exists: z.boolean().optional() })) })),
  variants: readable(VariantSchema),
  /** What Shop made of the options that were asked for. It leaves out the ones that do not exist. */
  selected: z.array(OptionSchema).optional().catch(undefined),
});
type ProductDocument = z.infer<typeof ProductDocumentSchema>;

export const ProductsSchema = z.object({ products: readable(ProductDocumentSchema) });
const SearchAnswerSchema = ProductsSchema.extend({
  pagination: z.object({ has_next_page: z.boolean().optional(), cursor: z.string().nullish() }).nullish().catch(null),
  messages: MessagesSchema,
});
export const ProductAnswerSchema = z.object({ product: ProductDocumentSchema });

const image = (media: z.infer<typeof MediaSchema>[]): string | null => webUrl(media.find(({ type }) => type === "image")?.url);

export function conditionOf({ condition }: Variant): Offer["condition"] {
  return condition?.includes("secondhand") ? "secondhand" : condition?.includes("new") ? "new" : null;
}

/** The item on the store's own site. Null when the address leads anywhere else, because people take it for the store's. */
export function itemPage({ url, seller }: Variant): string | null {
  const host = siteHost(url);
  return host !== null && (host === seller.domain || host === siteHost(seller.url)) ? webUrl(url, true) : null;
}

/** Null for an offer that BrowserNet could not buy: from a store of another kind, or in a currency that the owner's limits are not in. */
function toOffer(variant: Variant, product: ProductDocument, currency: string): Offer | null {
  const { seller } = variant;
  if (!isStoreDomain(seller.domain) || variant.price.currency !== currency) return null;
  return {
    merchantId: seller.domain,
    merchantName: plain(seller.name, 120) || seller.domain,
    sku: variant.id,
    options: variant.options.slice(0, 20).map(({ name, label }) => ({ name: name.slice(0, 100), label: label.slice(0, 200) })),
    price: variant.price.amount,
    currency: variant.price.currency,
    // A subscription cannot be bought once, and that is all BrowserNet does.
    available: variant.availability?.available === true && variant.requires?.selling_plan !== true,
    condition: conditionOf(variant),
    url: itemPage(variant),
    imageUrl: image(variant.media) ?? image(product.media),
    store: null,
  };
}

interface Wanted {
  currency: string;
  minPrice?: number | undefined;
  maxPrice?: number | undefined;
  /** Whether Shop was told which options are wanted. Without that, it speaks of the variant that it happened to pick. */
  optionsChosen: boolean;
}

function toProduct(product: ProductDocument, { currency, minPrice = 0, maxPrice = Number.MAX_SAFE_INTEGER, optionsChosen }: Wanted): Product {
  const depends = !optionsChosen && product.options.length > 1;
  return {
    id: product.id,
    title: plain(decodeEntities(product.title), 200) || "Untitled product",
    description: plain(htmlToText(product.description?.plain ?? ""), 1_000),
    rating: product.rating == null ? null : { value: product.rating.value, scale: product.rating.scale_max, count: product.rating.count },
    choices: product.options.slice(0, 20).map(({ name, values }) => ({
      name: name.slice(0, 100),
      values: values.slice(0, 100).map(({ label, available, exists }) => ({
        label: label.slice(0, 200),
        available: exists === false ? false : available === undefined || depends ? null : available,
      })),
    })),
    offers: product.variants
      .flatMap((variant) => toOffer(variant, product, currency) ?? [])
      .filter(({ price }) => price >= minPrice && price <= maxPrice)
      .slice(0, 20),
  };
}

/** Shop's advice to sign in is not for agents, because BrowserNet searches signed out on purpose. */
const ABOUT_SIGNING_IN: Readonly<Record<string, string | null>> = {
  pagination_limit_clamped: null,
  pagination_depth_capped: "Shop shows no more results than this. Use a narrower search to see others.",
};

const sameText = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Shop answers with every variant when it does not know an option, which would look as if all of them fit. */
function checkOptions({ selected, options }: ProductDocument, wanted: ProductLookup["options"] = []): void {
  if (selected === undefined) return;
  const unknown = wanted.filter(({ name, label }) => !selected.some((option) => sameText(option.name, name) && sameText(option.label, label)));
  if (unknown.length === 0) return;
  const known = options.map(({ name, values }) => `${name}: ${values.map(({ label }) => label).join(", ")}`).join("; ");
  throw new CatalogError("NOT_FOUND", plain(`This product does not come in ${unknown.map(({ name, label }) => `${name} ${label}`).join(", ")}. ${known === "" ? "It has no options." : `It comes in ${known}.`}`, 500));
}

export function toCatalogError(error: unknown): unknown {
  if (!(error instanceof ShopError)) return error;
  if (error.kind === "rate_limited") return new CatalogError("RATE_LIMITED", "Shop limits how often BrowserNet may search. Try again in a minute.");
  if (error.has("not_found")) return new CatalogError("NOT_FOUND", "There is no such product.");
  if (error.kind === "refused") return new CatalogError("NOT_FOUND", "Shop could not find that. Copy IDs and option names exactly as the search returned them.");
  return new CatalogError("UNAVAILABLE", "Shop's catalog did not answer. Try again in a moment.");
}

export interface Market {
  /** ISO 3166-1 alpha-2. */
  country: string;
  currency: string;
}

/** A search goes on to the next page until it has this many, because most of a page can be from stores that nobody should buy from. */
const ENOUGH = 5;
const MAX_PAGES = 3;
/** On one page. The rest of the stores is not looked at, because everybody shares the checks. */
const MAX_STORES = 40;

export function createShopCatalog({ client, market, trust }: { client: ShopClient; market: Market; trust: StoreTrust }): ProductCatalog {
  // Always signed out: what the owner bought before should not shape what an agent gets to see.
  const context = { address_country: market.country, currency: market.currency };
  const shipsHere = { ships_to: { country: market.country } };
  const sold = (product: Product): boolean => product.offers.length > 0;

  /** Only what comes from stores that BrowserNet trusts, and what became of the others. */
  async function vetted(documents: ProductDocument[], products: Product[], signal: AbortSignal): Promise<{ products: Product[]; refused: Map<string, Verdict> }> {
    const sellers = new Map(documents.flatMap(({ variants }) => variants.map(({ seller }) => [seller.domain, seller] as const)));
    const needed = new Set(products.flatMap(({ offers }) => offers.map(({ merchantId }) => merchantId)));
    const verdicts = new Map(await Promise.all([...needed].slice(0, MAX_STORES).map(async (domain) => [domain, await trust.check(sellers.get(domain) ?? { domain }, signal)] as const)));
    return {
      products: products
        .map((product) => ({
          ...product,
          offers: product.offers.flatMap((offer) => {
            const verdict = verdicts.get(offer.merchantId);
            if (verdict?.kind !== "trusted") return [];
            // Shop could name another site for the same store beside another item, and only one of them was looked at.
            const isItsOwn = [verdict.record.site, offer.merchantId].includes(siteHost(offer.url) ?? "");
            return [{ ...offer, url: isItsOwn ? offer.url : null, store: verdict.record }];
          }),
        }))
        .filter(sold),
      refused: new Map([...verdicts].filter(([, { kind }]) => kind !== "trusted")),
    };
  }

  /** For an answer with nothing in it, which must not look as if there were no such things. */
  function checkWorked(refused: Map<string, Verdict>): void {
    if ([...refused.values()].some(({ kind }) => kind === "unknown")) throw new CatalogError("UNAVAILABLE", "BrowserNet could not check the stores that sell this just now. Try again in a moment.");
  }

  return {
    async search(input, signal) {
      const { query, minPrice, maxPrice, merchantId, condition, limit, cursor } = ProductSearchSchema.parse(input);
      const price = { ...(minPrice === undefined ? {} : { min: minPrice }), ...(maxPrice === undefined ? {} : { max: maxPrice }) };
      const found: Product[] = [];
      const notices = new Set<string>();
      const refused = new Map<string, Verdict>();
      let next = cursor ?? null;
      let seen = 0;
      let unsuitable = 0;
      try {
        for (let page = 1; page === 1 || (page <= MAX_PAGES && refused.size > 0 && next !== null && found.length < Math.min(ENOUGH, limit)); page += 1) {
          const answer = SearchAnswerSchema.parse(
            await client.call(
              "search_catalog",
              {
                catalog: {
                  query,
                  context,
                  filters: {
                    ...shipsHere,
                    available: true,
                    ...(Object.keys(price).length === 0 ? {} : { price }),
                    ...(merchantId === undefined ? {} : { shops: [merchantId] }),
                    ...(condition === undefined ? {} : { condition: [condition] }),
                  },
                  pagination: { limit, ...(next === null ? {} : { cursor: next }) },
                },
              },
              { signal },
            ),
          );
          const products = answer.products.map((product) => toProduct(product, { currency: market.currency, minPrice, maxPrice, optionsChosen: false })).filter(sold);
          seen += answer.products.length;
          unsuitable += answer.products.length - products.length;
          const checked = await vetted(answer.products, products, signal);
          found.push(...checked.products.filter(({ id }) => !found.some((product) => product.id === id)));
          for (const [domain, verdict] of checked.refused) refused.set(domain, verdict);
          for (const { code = "", content } of answer.messages) notices.add(code in ABOUT_SIGNING_IN ? (ABOUT_SIGNING_IN[code] ?? "") : plain(content ?? "", 500));
          next = answer.pagination?.has_next_page === true && answer.pagination.cursor ? answer.pagination.cursor : null;
        }
        if (found.length === 0) checkWorked(refused);
        const [only] = refused.values();
        return {
          products: found,
          nextCursor: next,
          notices: [
            ...(only === undefined || only.kind === "trusted" ? [] : [merchantId === undefined ? `Items from ${refused.size} ${refused.size === 1 ? "store" : "stores"} were left out, because BrowserNet only shows stores that it could check: with a web address that has existed for years and good ratings of their own.` : only.reason]),
            ...(unsuitable === 0 ? [] : [`${unsuitable} of ${seen} results were left out. They are not sold in ${market.currency}, are outside the price limits, or come from a store that BrowserNet cannot buy from.`]),
            ...notices,
          ]
            .filter((notice) => notice !== "")
            .slice(0, 10),
        };
      } catch (error) {
        throw error instanceof z.ZodError ? new CatalogError("UNAVAILABLE", "Shop's catalog gave an answer that could not be read.") : toCatalogError(error);
      }
    },

    async lookup({ productId, options }, signal) {
      try {
        const answer = ProductAnswerSchema.parse(
          await client.call("get_product", { catalog: { id: productId, context, filters: { ...shipsHere, available: false }, ...(options === undefined ? {} : { selected: options }) } }, { signal }),
        );
        checkOptions(answer.product, options);
        const product = toProduct(answer.product, { currency: market.currency, optionsChosen: options !== undefined && options.length > 0 });
        if (!sold(product)) throw new CatalogError("NOT_FOUND", "No store that BrowserNet can buy from sells this product.");
        const { products, refused } = await vetted([answer.product], [product], signal);
        const [checked] = products;
        if (checked !== undefined) return checked;
        checkWorked(refused);
        const [only, ...others] = refused.values();
        throw new CatalogError("NOT_FOUND", only === undefined || only.kind === "trusted" || others.length > 0 ? "No store that BrowserNet trusts sells this product." : only.reason);
      } catch (error) {
        throw error instanceof z.ZodError ? new CatalogError("UNAVAILABLE", "Shop's catalog gave an answer that could not be read.") : toCatalogError(error);
      }
    },
  };
}
