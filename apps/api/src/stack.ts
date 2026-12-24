import { type Buyer, MerchantSchema, type RouteAdapter, type SandboxRoute, type WalletAdapter } from "@browsernet/contracts";
import { createPurchaseService, openPgliteStore } from "@browsernet/core";
import { createBrowserRoute } from "@browsernet/route-browser";
import { createUcpRoute } from "@browsernet/route-ucp";
import { startSandbox } from "@browsernet/sandbox";
import type { PhotonOptions } from "@browsernet/texting";
import { createLinkTestWallet, createSandboxWallet } from "@browsernet/wallet";
import { OWNER_ID } from "./auth.ts";
import { createCardScanner } from "./card-scan.ts";
import { createCredentials, type Credentials } from "./credentials.ts";
import { createSandboxCatalog } from "./sandbox-catalog.ts";
import type { PhoneFiles } from "./phone.ts";
import { createSecretMemory, type SecretFile } from "@browsernet/contracts/secret-file";
import { closeAll } from "./closers.ts";
import { DEFAULT_API_PORT, DEFAULT_CONSOLE_URL, serve } from "./serve.ts";
import type { TextHelperOptions } from "./text-helpers.ts";

type ServiceDeps = Parameters<typeof createPurchaseService>[0];
type Sandbox = Awaited<ReturnType<typeof startSandbox>>;

export const DEFAULT_PORTS = { api: DEFAULT_API_PORT, sandbox: 4300, payment: 4301, rogue: 4302 } as const;

const TEST_BUYER: Buyer = {
  email: "owner@example.com",
  firstName: "Test",
  lastName: "Owner",
  phone: "+1 415 555 0100",
  address: { line1: "100 Test Street", city: "San Francisco", region: "CA", postalCode: "94107", country: "US" },
};

export interface StackOptions {
  /** Registers the merchant with only these routes. The default is every route the sandbox offers. */
  routes?: SandboxRoute[];
  /** Multiplies the sandbox's delays. */
  timeScale?: number;
  timing?: ServiceDeps["timing"];
  /** 0 picks a free port. Anything left out uses the documented default. */
  ports?: Partial<Record<keyof typeof DEFAULT_PORTS, number>>;
  /** Where the database lives. In memory when left out. */
  dataDir?: string;
  wallet?: Exclude<WalletAdapter["kind"], "none">;
  /** The Link CLI to run. Found on the PATH when left out. */
  linkCli?: string;
  /** Overrides parts of the default test policy: 500 USD per purchase and 2000 USD per day. */
  policy?: Partial<ServiceDeps["policy"]>;
  /** Random for each start when left out. */
  credentials?: Credentials;
  /** Where the connected agents are kept. In memory when left out. */
  agentsFile?: SecretFile;
  textsFile?: SecretFile;
  helperFile?: SecretFile;
  /** Where an agent that answers texts keeps its files. Without it, fixed rules answer. */
  helperHome?: string;
  helperCommands?: TextHelperOptions["commands"];
  /** The connection to the owner's phone. In memory when left out. */
  phoneFiles?: PhoneFiles;
  /** BrowserNet's own project at Photon. Without it, no phone can be connected. */
  photon?: PhotonOptions;
  /** Where the owner's browser is sent when an agent app asks to be connected. */
  consoleUrl?: string;
}

export interface Stack extends Credentials {
  apiUrl: string;
  sandbox: Sandbox & { sandboxOrigin: string };
  /** Where in the database a test card number was found, as "table.column of purchase". Empty when there is none. */
  scanForCards(): Promise<string[]>;
  close(): Promise<void>;
}

export async function startStack(options: StackOptions = {}): Promise<Stack> {
  const ports = { ...DEFAULT_PORTS, ...options.ports };
  const credentials = options.credentials ?? createCredentials();
  const closers: (() => Promise<void>)[] = [];
  try {
    const sandbox = await startSandbox({
      port: ports.sandbox,
      paymentPort: ports.payment,
      roguePort: ports.rogue,
      timeScale: options.timeScale ?? 1,
    });
    closers.push(() => sandbox.close());
    const merchant = MerchantSchema.parse({ ...sandbox.merchant, routes: options.routes ?? sandbox.merchant.routes });

    const store = await openPgliteStore({ dataDir: options.dataDir });
    closers.push(() => store.close());

    const routes: Partial<Record<SandboxRoute, RouteAdapter>> = {};
    if (merchant.routes.includes("ucp")) routes.ucp = createUcpRoute();
    if (merchant.routes.includes("browser")) routes.browser = createBrowserRoute();
    for (const route of Object.values(routes)) closers.push(async () => route.close?.());

    const policy = { perPurchaseCap: 50_000, dailyCap: 200_000, currency: merchant.currency, allowedMerchants: [merchant.id], ...options.policy };
    const service = createPurchaseService({
      store,
      merchants: [merchant],
      routes,
      wallet: options.wallet === "link-test" ? createLinkTestWallet({ binary: options.linkCli }) : createSandboxWallet(),
      owner: { id: OWNER_ID, buyer: TEST_BUYER },
      policy,
      timing: options.timing,
    });
    closers.push(() => service.stop());
    await service.start();

    const apiUrl = await serve({
      service,
      catalog: createSandboxCatalog(merchant),
      storeAccount: null,
      credentials,
      mode: "sandbox",
      limits: { perPurchase: policy.perPurchaseCap, perDay: policy.dailyCap, currency: policy.currency },
      agentsFile: options.agentsFile ?? createSecretMemory(),
      textsFile: options.textsFile ?? createSecretMemory(),
      helperFile: options.helperFile ?? createSecretMemory(),
      helperHome: options.helperHome ?? null,
      ...(options.helperCommands && { helperCommands: options.helperCommands }),
      phoneFiles: options.phoneFiles ?? { account: createSecretMemory(), state: createSecretMemory() },
      photon: options.photon ?? null,
      consoleUrl: options.consoleUrl ?? DEFAULT_CONSOLE_URL,
      port: ports.api,
      closers,
    });

    let closing: Promise<void> | undefined;
    return {
      apiUrl,
      sandbox: { ...sandbox, sandboxOrigin: sandbox.origin },
      ...credentials,
      scanForCards: createCardScanner(store),
      close: () => (closing ??= closeAll(closers)),
    };
  } catch (error) {
    // The reason it did not start matters more than a problem while clearing up.
    await closeAll(closers).catch(() => undefined);
    throw error;
  }
}
