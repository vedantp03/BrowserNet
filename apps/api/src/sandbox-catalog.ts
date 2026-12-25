import { CatalogError, type Merchant, type Product, type ProductCatalog, ProductSearchSchema, SCENARIOS } from "@browsernet/contracts";

const NOTICE = "This is BrowserNet's practice shop. Nothing in it is real, and no real money moves.";

/** The practice shop's shelf. Each item stands for something that can happen at a checkout. */
export function createSandboxCatalog(merchant: Merchant): ProductCatalog {
  const products = SCENARIOS.map(
    ({ sku, title, price, behavior }): Product => ({
      id: sku,
      title,
      description: `Practice item. ${behavior}`,
      rating: null,
      choices: [],
      offers: [{ merchantId: merchant.id, merchantName: merchant.name, sku, options: [], price, currency: merchant.currency, available: true, condition: "new", url: null, imageUrl: null, store: null }],
    }),
  );

  return {
    async search(input) {
      const { query, minPrice = 0, maxPrice = Number.MAX_SAFE_INTEGER, merchantId = merchant.id, condition, limit, cursor } = ProductSearchSchema.parse(input);
      const words = query.toLowerCase().split(/\s+/);
      const matches = products.filter(({ id, title, offers }) => {
        const text = `${id} ${title}`.toLowerCase();
        return merchantId === merchant.id && condition !== "secondhand" && offers.every(({ price }) => price >= minPrice && price <= maxPrice) && words.some((word) => text.includes(word));
      });
      // A shelf this small is shown whole when nothing fits, so that an agent can see what there is to practise with.
      // Not when there are price limits: somebody who wants a cheaper mug must not be shown a dearer kettle.
      const hasLimits = input.minPrice !== undefined || input.maxPrice !== undefined;
      const shown = matches.length > 0 || merchantId !== merchant.id || hasLimits ? matches : products;
      const notices = shown.length === 0 && hasLimits ? [NOTICE, "Nothing here fits. Search without price limits to see everything there is."] : [NOTICE];
      const start = cursor !== undefined && /^\d{1,4}$/.test(cursor) ? Number(cursor) : 0;
      const end = start + limit;
      return { products: shown.slice(start, end), nextCursor: end < shown.length ? String(end) : null, notices };
    },
    async lookup({ productId }) {
      const product = products.find(({ id }) => id === productId);
      if (product === undefined) throw new CatalogError("NOT_FOUND", "There is no such product");
      return product;
    },
  };
}
