import { z } from "zod";
import { MerchantSchema, PurchaseRequestSchema, StoreRecordSchema } from "./entities.ts";
import { CurrencySchema, MinorUnitsSchema } from "./money.ts";

/** One exact variant at one merchant. `merchantId` and `sku` are what a purchase request needs. */
export const OfferSchema = z.object({
  merchantId: MerchantSchema.shape.id,
  merchantName: z.string().min(1).max(120),
  sku: PurchaseRequestSchema.shape.sku,
  /** The chosen options, such as Size: M. Empty when the product has none. */
  options: z.array(z.object({ name: z.string().max(100), label: z.string().max(200) })).max(20),
  /** Without shipping and tax. Only a quote has the total. */
  price: MinorUnitsSchema,
  currency: CurrencySchema,
  available: z.boolean(),
  /** Null when the catalog did not say. */
  condition: z.enum(["new", "secondhand"]).nullable(),
  url: z.url().nullable(),
  imageUrl: z.url().nullable(),
  /** Why BrowserNet trusts the store. Null where nobody checks stores, as in the practice shop. */
  store: StoreRecordSchema.nullable(),
});
export type Offer = z.infer<typeof OfferSchema>;

export const ProductSchema = z.object({
  id: z.string().min(1).max(200),
  title: z.string().min(1).max(200),
  description: z.string().max(1_000),
  /** For the product, whoever sells it. The store's own ratings are in `store`. */
  rating: z.object({ value: z.number(), scale: z.number(), count: z.number().int() }).nullable(),
  /**
   * Everything the product comes in. `available` is for the value together with the options that were asked for,
   * and null when the catalog did not say or when that depends on options that were not.
   */
  choices: z
    .array(z.object({ name: z.string().max(100), values: z.array(z.object({ label: z.string().max(200), available: z.boolean().nullable() })).max(100) }))
    .max(20),
  offers: z.array(OfferSchema).max(20),
});
export type Product = z.infer<typeof ProductSchema>;

const SearchFieldsSchema = z.strictObject({
  query: z.string().trim().min(1).max(200),
  /** Item price limits in minor units of the owner's currency, without shipping and tax. */
  minPrice: MinorUnitsSchema.optional(),
  maxPrice: MinorUnitsSchema.optional(),
  /** Only this store's products. */
  merchantId: MerchantSchema.shape.id.optional(),
  condition: z.enum(["new", "secondhand"]).optional(),
  limit: z.number().int().min(1).max(10).default(8),
  /** From the previous page, with everything else unchanged. */
  cursor: z.string().min(1).max(2_000).optional(),
});
/** The fields without the rule that ties them together, for schemas that are built from them. */
export const PRODUCT_SEARCH_FIELDS = SearchFieldsSchema.shape;
export const ProductSearchSchema = SearchFieldsSchema.refine(({ minPrice = 0, maxPrice = Number.MAX_SAFE_INTEGER }) => minPrice <= maxPrice, {
  message: "minPrice must not be above maxPrice",
  path: ["minPrice"],
});
export type ProductSearch = z.input<typeof ProductSearchSchema>;

export const ProductPageSchema = z.object({
  products: z.array(ProductSchema),
  nextCursor: z.string().nullable(),
  /** What the catalog said about the search itself, such as a filter it could not apply. */
  notices: z.array(z.string().max(500)).max(10),
});
export type ProductPage = z.infer<typeof ProductPageSchema>;

export const ProductLookupSchema = z.strictObject({
  productId: ProductSchema.shape.id,
  /** Option names and labels exactly as the catalog returned them. */
  options: OfferSchema.shape.options.optional(),
});
export type ProductLookup = z.infer<typeof ProductLookupSchema>;

export const CATALOG_ERROR_CODES = ["NOT_FOUND", "UNAVAILABLE", "RATE_LIMITED"] as const;
export type CatalogErrorCode = (typeof CATALOG_ERROR_CODES)[number];

export class CatalogError extends Error {
  readonly code: CatalogErrorCode;

  constructor(code: CatalogErrorCode, message: string) {
    super(message);
    this.name = "CatalogError";
    this.code = code;
  }
}

/** Finds products, from stores that BrowserNet trusts only. Titles and descriptions are merchant text. Throws CatalogError. */
export interface ProductCatalog {
  search(search: ProductSearch, signal: AbortSignal): Promise<ProductPage>;
  lookup(lookup: ProductLookup, signal: AbortSignal): Promise<Product>;
}

export const StoreAccountStatusSchema = z.object({
  state: z.enum(["disconnected", "connecting", "connected", "expired"]),
  /** Where the owner approves the connection, while that is pending. */
  signIn: z.object({ url: z.url(), code: z.string().max(40).nullable(), expiresAt: z.iso.datetime() }).nullable(),
  connectedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  /** Where orders go unless the owner changes it at the checkout. Null when the account has no address. */
  deliverTo: z.string().max(400).nullable(),
  manageUrl: z.url().nullable(),
  /** Why the last attempt to connect or to read the account did not work. */
  problem: z.string().max(300).nullable(),
});
export type StoreAccountStatus = z.infer<typeof StoreAccountStatusSchema>;

/** What the platform's page sends back through the owner's browser: a one-time code, or the reason there is none. */
export const SignInAnswerSchema = z.union([
  z.strictObject({ state: z.string().min(1).max(200), code: z.string().min(1).max(4_000) }),
  z.strictObject({ state: z.string().min(1).max(200), error: z.string().min(1).max(200) }),
]);
export type SignInAnswer = z.infer<typeof SignInAnswerSchema>;

/** The owner's account at a shopping platform. It supplies the delivery address and the order history. */
/** `link_ended` when a sign-in for any device is over and led to no connection, unless a new one took its place. */
export type StoreAccountEvent = "connected" | "disconnected" | "link_ended";

export interface StoreAccount {
  status(): Promise<StoreAccountStatus>;
  /**
   * Starts a sign-in and returns at once. Only the owner can finish it, on the platform's own page. That page
   * may only work on the computer that BrowserNet runs on. With `onAnyDevice` it also works on the owner's
   * phone, and the platform may end such a connection sooner. A sign-in that is still open is returned again,
   * unless the owner wants a new one because that one is of no use to them.
   */
  connect(options?: { onAnyDevice: boolean; isNew?: boolean }): Promise<StoreAccountStatus>;
  /** Ends a sign-in that sends the owner back here. An answer to any other sign-in changes nothing. */
  finish(answer: SignInAnswer): Promise<StoreAccountStatus>;
  disconnect(): Promise<StoreAccountStatus>;
  /** Calls back after each of these. The status then says more. Returns how to stop it. */
  onChange(listener: (event: StoreAccountEvent) => void): () => void;
}
