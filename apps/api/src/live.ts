import type { Buyer, Secret, WalletAdapter } from "@browsernet/contracts";
import { createPurchaseService, openPgliteStore } from "@browsernet/core";
import { createShopAccount, createShopCatalog, createShopClient, createShopRoute, findPlayMerchant, findShopMerchant, type ShopRegistration, withPlayMoney } from "@browsernet/shop";
import type { PhotonOptions } from "@browsernet/texting";
import { createSandboxWallet } from "@browsernet/wallet";
import { OWNER_ID } from "./auth.ts";
import { createCredentials, type Credentials } from "./credentials.ts";
import type { PhoneFiles } from "./phone.ts";
import { createSecretMemory, type SecretFile } from "./secret-file.ts";
import { closeAll, DEFAULT_API_PORT, DEFAULT_CONSOLE_URL, serve } from "./serve.ts";

type ServiceDeps = Parameters<typeof createPurchaseService>[0];

/** The console's page that Shop sends the owner back to. The registration at Shopify has to list it. */
const SHOP_CALLBACK = "/connections/shop/callback";
const HOUR_MS = 60 * 60_000;
/** Every request opens a checkout at a real store. This is far above what one owner can decide on. */
const MAX_REQUESTS_PER_HOUR = 30;

export interface LiveOptions {
  /** Goes as far as the stores' checkouts, and then plays the payment. No store gets an order. */
  playMoney?: boolean;
  /** Two letters. Products and prices are the ones for this country. */
  country?: string;
  /** Three letters. The limits are in it, and only offers in it are shown. */
  currency?: string;
  /** In minor units of the currency. */
  perPurchaseCap?: number;
  dailyCap?: number;
  dataDir?: string;
  credentials?: Credentials;
  accountFile?: SecretFile;
  agentsFile?: SecretFile;
  textsFile?: SecretFile;
  helperFile?: SecretFile;
  /** Where an agent that answers texts keeps its files. Without it, fixed rules answer. */
  helperHome?: string;
  helperCommand?: string[];
  /** The connection to the owner's phone. In memory when left out. */
  phoneFiles?: PhoneFiles;
  /** BrowserNet's own project at Photon. Without it, no phone can be connected. */
  photon?: PhotonOptions;
  /** BrowserNet's own registration with Shop, whose sign-ins it can renew. Without one, the owner signs in every hour. */
  shopRegistration?: { clientId: string; clientSecret: Secret };
  consoleUrl?: string;
  port?: number;
  timing?: ServiceDeps["timing"];
  /** Where Shop is. Only tests change it. */
  shop?: { url: string; authUrl: string };
}

export interface Live extends Credentials {
  apiUrl: string;
  close(): Promise<void>;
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
export async function startLive(options: LiveOptions = {}): Promise<Live> {
  const { country = "US", currency = "USD", perPurchaseCap = 200_000, dailyCap = 500_000, playMoney = false, shop } = options;
  const credentials = options.credentials ?? createCredentials();
  const closers: (() => Promise<void>)[] = [];
  try {
    const store = await openPgliteStore({ dataDir: options.dataDir });
    closers.push(() => store.close());

    const consoleUrl = options.consoleUrl ?? DEFAULT_CONSOLE_URL;
    const registration: ShopRegistration | undefined = options.shopRegistration && { ...options.shopRegistration, redirectUri: `${consoleUrl}${SHOP_CALLBACK}` };
    const client = createShopClient(shop && { url: shop.url });
    const account = createShopAccount({ client, secrets: options.accountFile ?? createSecretMemory(), ...(registration && { registration }), ...(shop && { authUrl: shop.authUrl }) });
    closers.push(() => account.close());

    const route = createShopRoute({ client, account, country });
    const service = createPurchaseService({
      store,
      merchants: [],
      findMerchant: (id) => (playMoney ? findPlayMerchant(id, currency) : findShopMerchant(id, currency)),
      routes: { shop: playMoney ? withPlayMoney(route) : route },
      wallet: playMoney ? createSandboxWallet() : NO_WALLET,
      account,
      owner: { id: OWNER_ID, buyer: NO_BUYER },
      policy: { perPurchaseCap, dailyCap, currency, allowedMerchants: [], ...(playMoney ? { anyTestMerchant: true } : { anyMerchantPaidByOwner: true }), maxWaitingPerAgent: 20, maxRequestsPerHour: MAX_REQUESTS_PER_HOUR },
      // An owner may look at it in the evening. The live checkout is compared again before they are sent there.
      timing: { quoteTtlMs: 12 * HOUR_MS, ...options.timing },
    });
    closers.push(() => service.stop());
    await service.start();

    const apiUrl = await serve({
      service,
      catalog: createShopCatalog({ client, market: { country, currency } }),
      storeAccount: account,
      credentials,
      mode: playMoney ? "play" : "live",
      limits: { perPurchase: perPurchaseCap, perDay: dailyCap, currency },
      agentsFile: options.agentsFile ?? createSecretMemory(),
      textsFile: options.textsFile ?? createSecretMemory(),
      helperFile: options.helperFile ?? createSecretMemory(),
      helperHome: options.helperHome ?? null,
      ...(options.helperCommand && { helperCommand: options.helperCommand }),
      phoneFiles: options.phoneFiles ?? { account: createSecretMemory(), state: createSecretMemory() },
      photon: options.photon ?? null,
      consoleUrl,
      port: options.port ?? DEFAULT_API_PORT,
      closers,
    });
    let closing: Promise<void> | undefined;
    return { apiUrl, ...credentials, close: () => (closing ??= closeAll(closers)) };
  } catch (error) {
    // The reason it did not start matters more than a problem while clearing up.
    await closeAll(closers).catch(() => undefined);
    throw error;
  }
}
