import type { AddressInfo } from "node:net";
import { type Buyer, MerchantSchema, type RouteAdapter, type RouteKind, type WalletAdapter } from "@browsernet/contracts";
import { createPurchaseService, openPgliteStore } from "@browsernet/core";
import { createBrowserRoute } from "@browsernet/route-browser";
import { createUcpRoute } from "@browsernet/route-ucp";
import { startSandbox } from "@browsernet/sandbox";
import { createLinkTestWallet, createSandboxWallet } from "@browsernet/wallet";
import { createApi } from "./api.ts";
import { OWNER_ID } from "./auth.ts";
import { createCardScanner } from "./card-scan.ts";
import { createCredentials, type Credentials } from "./credentials.ts";

type ServiceDeps = Parameters<typeof createPurchaseService>[0];
type Sandbox = Awaited<ReturnType<typeof startSandbox>>;

export const DEFAULT_PORTS = { api: 4100, sandbox: 4300, payment: 4301, rogue: 4302 } as const;
const AGENT_ID = "agent-local";

const TEST_BUYER: Buyer = {
  email: "owner@example.com",
  firstName: "Test",
  lastName: "Owner",
  phone: "+1 415 555 0100",
  address: { line1: "100 Test Street", city: "San Francisco", region: "CA", postalCode: "94107", country: "US" },
};

export interface StackOptions {
  /** Registers the merchant with only these routes. The default is every route the sandbox offers. */
  routes?: RouteKind[];
  /** Multiplies the sandbox's delays. */
  timeScale?: number;
  timing?: ServiceDeps["timing"];
  /** 0 picks a free port. Anything left out uses the documented default. */
  ports?: Partial<Record<keyof typeof DEFAULT_PORTS, number>>;
  /** Where the database lives. In memory when left out. */
  dataDir?: string;
  wallet?: WalletAdapter["kind"];
  /** The Link CLI to run. Found on the PATH when left out. */
  linkCli?: string;
  /** Overrides parts of the default test policy: 500 USD per purchase and 2000 USD per day. */
  policy?: Partial<ServiceDeps["policy"]>;
  /** Random for each start when left out. */
  credentials?: Credentials;
}

export interface Stack extends Credentials {
  apiUrl: string;
  sandbox: Sandbox & { sandboxOrigin: string };
  /** Where in the database a test card number was found, as "table.column of purchase". Empty when there is none. */
  scanForCards(): Promise<string[]>;
  close(): Promise<void>;
}

/** Closes in reverse order of opening, and carries on past a failure so that nothing is left running. */
async function closeAll(closers: (() => Promise<void>)[]): Promise<void> {
  const errors: unknown[] = [];
  for (const close of closers.toReversed()) {
    try {
      await close();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "Some parts of the stack did not close cleanly");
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

    const routes: Partial<Record<RouteKind, RouteAdapter>> = {};
    if (merchant.routes.includes("ucp")) routes.ucp = createUcpRoute();
    if (merchant.routes.includes("browser")) routes.browser = createBrowserRoute();
    for (const route of Object.values(routes)) closers.push(async () => route.close?.());

    const service = createPurchaseService({
      store,
      merchants: [merchant],
      routes,
      wallet: options.wallet === "link-test" ? createLinkTestWallet({ binary: options.linkCli }) : createSandboxWallet(),
      owner: { id: OWNER_ID, buyer: TEST_BUYER },
      policy: {
        perPurchaseCap: 50_000,
        dailyCap: 200_000,
        currency: merchant.currency,
        allowedMerchants: [merchant.id],
        ...options.policy,
      },
      timing: options.timing,
    });
    closers.push(() => service.stop());
    await service.start();

    const api = createApi({
      service,
      auth: { ownerToken: credentials.ownerToken, agentKeys: { [credentials.agentKey]: AGENT_ID } },
    });
    closers.push(() => api.close());
    await api.listen({ host: "127.0.0.1", port: ports.api });
    // listen() resolved on a TCP port, so the address is never a pipe name or null.
    const { port } = api.server.address() as AddressInfo;

    let closing: Promise<void> | undefined;
    return {
      apiUrl: `http://localhost:${port}`,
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
