import type { AppInfo, Buyer, ProductCatalog, PurchaseService, Secret, StoreAccount, WalletAdapter } from "@browsernet/contracts";
import { createPurchaseService, type Store } from "@browsernet/core";
import { createDomainAges, createShopAccount, createShopCatalog, createShopClient, createShopRoute, createStoreTrust, findPlayMerchant, findShopMerchant, type ShopRegistration, withPlayMoney } from "@browsernet/shop";
import { createSandboxWallet } from "@browsernet/wallet";
import type { Closer } from "./closers.ts";
import type { SecretFile } from "@browsernet/contracts/secret-file";

type ServiceDeps = Parameters<typeof createPurchaseService>[0];

/** The console's page that Shop sends the owner back to. The registration at Shopify has to list it. */
const SHOP_CALLBACK = "/connections/shop/callback";
const HOUR_MS = 60 * 60_000;
/** Every request opens a checkout at a real store. This is far above what one owner can decide on. */
const MAX_REQUESTS_PER_HOUR = 30;

export interface StoresOptions {
  /** Goes as far as the stores' checkouts, and then plays the payment. No store gets an order. */
  playMoney?: boolean;
  /** Two letters. Products and prices are the ones for this country. */
  country?: string;
  /** Three letters. The limits are in it, and only offers in it are shown. */
  currency?: string;
  /** In minor units of the currency. Every owner has these limits for themselves. */
  perPurchaseCap?: number;
  dailyCap?: number;
  /** BrowserNet's own registration with Shop, whose sign-ins it can renew. Without one, owners sign in every hour. */
  shopRegistration?: { clientId: string; clientSecret: Secret };
  timing?: ServiceDeps["timing"];
  /** Stores that nobody can buy from here, by their site or their name at Shopify. */
  blockedStores?: readonly string[];
  /** Where Shop is, and since when all the stores there have had their sites. Only tests change it, and no test asks a real registry. */
  shop?: { url: string; authUrl: string; sitesSince: string };
}

/** What one owner needs to buy from real stores. */
export interface Shopping {
  service: PurchaseService;
  catalog: ProductCatalog;
  storeAccount: StoreAccount;
}

export interface Stores {
  mode: Exclude<AppInfo["mode"], "sandbox">;
  limits: AppInfo["limits"];
  open(owner: { id: string; store: Store; accountFile: SecretFile; closers: Closer[] }): Promise<Shopping>;
}

/** The owner pays every live store themselves, so there is no card to give out and nothing may ask for one. */
const NO_WALLET: WalletAdapter = {
  kind: "none",
  requestSpend: () => Promise.reject(new Error("Live stores are paid by the owner")),
  getSpend: () => Promise.reject(new Error("Live stores are paid by the owner")),
  credential: () => Promise.reject(new Error("Live stores are paid by the owner")),
  cancel: () => Promise.resolve(),
};

/** Nobody. The Shop route takes the address from the owner's own Shop account, and it is the only route here. */
const NO_BUYER: Buyer = {
  email: "nobody@example.invalid",
  firstName: "The",
  lastName: "Owner",
  address: { line1: "Not used", city: "Not used", region: "Not used", postalCode: "00000", country: "US" },
};

/** Real stores, through Shop. BrowserNet prepares and checks the checkout, and the owner pays on the store's page, unless it is all with play money. */
export function createStores({ country = "US", currency = "USD", perPurchaseCap = 200_000, dailyCap = 500_000, playMoney = false, shopRegistration, timing, blockedStores, shop }: StoresOptions, consoleUrl: string): Stores {
  const client = createShopClient(shop && { url: shop.url });
  const market = { country, currency };
  // One for everybody, so that a store is only looked at once.
  const trust = createStoreTrust({ client, market, ages: shop === undefined ? createDomainAges() : async () => Date.parse(shop.sitesSince), ...(blockedStores && { blocked: blockedStores }) });
  const catalog = createShopCatalog({ client, market, trust });
  const registration: ShopRegistration | undefined = shopRegistration && { ...shopRegistration, redirectUri: `${consoleUrl}${SHOP_CALLBACK}` };

  return {
    mode: playMoney ? "play" : "live",
    limits: { perPurchase: perPurchaseCap, perDay: dailyCap, currency },
    async open({ id, store, accountFile, closers }) {
      const account = createShopAccount({ client, secrets: accountFile, ...(registration && { registration }), ...(shop && { authUrl: shop.authUrl }) });
      closers.push(() => account.close());
      const route = createShopRoute({ client, account, country, trust });
      const service = createPurchaseService({
        store,
        merchants: [],
        findMerchant: (merchantId) => (playMoney ? findPlayMerchant(merchantId, currency) : findShopMerchant(merchantId, currency)),
        routes: { shop: playMoney ? withPlayMoney(route) : route },
        wallet: playMoney ? createSandboxWallet() : NO_WALLET,
        account,
        owner: { id, buyer: NO_BUYER },
        policy: { perPurchaseCap, dailyCap, currency, allowedMerchants: [], ...(playMoney ? { anyTestMerchant: true } : { anyMerchantPaidByOwner: true }), maxWaitingPerAgent: 20, maxRequestsPerHour: MAX_REQUESTS_PER_HOUR },
        // An owner may look at it in the evening. The live checkout is compared again before they are sent there.
        timing: { quoteTtlMs: 12 * HOUR_MS, ...timing },
      });
      closers.push(() => service.stop());
      await service.start();
      return { service, catalog, storeAccount: account };
    },
  };
}
