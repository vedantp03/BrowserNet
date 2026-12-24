import type { AddressInfo } from "node:net";
import { MerchantSchema } from "@browsernet/contracts";
import { createPurchaseService, openPgliteStore } from "@browsernet/core";
import { createBrowserRoute } from "@browsernet/route-browser";
import { createUcpRoute } from "@browsernet/route-ucp";
import { createSandboxWallet } from "@browsernet/wallet";
import { z } from "zod";
import { createApi } from "../src/api.ts";
import { onlyOwner } from "../src/space.ts";
import { fakeParts } from "./helpers.ts";

/**
 * BrowserNet without the sandbox, so that a test can kill this process while the merchant lives on.
 * It has no signal handlers on purpose: the test only ever ends it with SIGKILL.
 */
const OptionsSchema = z.object({
  merchant: MerchantSchema,
  dataDir: z.string().min(1),
  auth: z.object({ ownerToken: z.string(), agentKeys: z.record(z.string(), z.string()) }),
});
const { merchant, dataDir, auth } = OptionsSchema.parse(JSON.parse(process.argv[2] ?? "null"));

const service = createPurchaseService({
  store: await openPgliteStore({ dataDir }),
  merchants: [merchant],
  routes: { ucp: createUcpRoute(), browser: createBrowserRoute() },
  wallet: createSandboxWallet(),
  owner: {
    id: "owner",
    buyer: {
      email: "owner@example.com",
      firstName: "Test",
      lastName: "Owner",
      address: { line1: "100 Test Street", city: "San Francisco", region: "CA", postalCode: "94107", country: "US" },
    },
  },
  policy: { perPurchaseCap: 50_000, dailyCap: 200_000, currency: merchant.currency, allowedMerchants: [merchant.id] },
  timing: { reconcileInitialMs: 50, reconcileMaxMs: 500, reconcileDeadlineMs: 20_000 },
});
await service.start();
const { space, ...parts } = await fakeParts();
const api = createApi({ ...parts, identify: onlyOwner(auth, { ...space, service }) });
await api.listen({ host: "127.0.0.1", port: 0 });
// listen() resolved on a TCP port, so the address is never a pipe name or null.
console.log(`ready ${(api.server.address() as AddressInfo).port}`);
