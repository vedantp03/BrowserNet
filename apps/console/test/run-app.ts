/** Starts BrowserNet as `npm start` does, with the options in the first argument. Its own process, so that stopping it is tested too. */
import { Secret } from "@browsernet/contracts";
import { type RunOptions, runUntilSignal } from "../../api/src/run.ts";

/** What JSON cannot carry, because secrets never print themselves. */
export interface Secrets {
  shop?: string;
  photon?: string;
}

const [, , options = "", secrets = "{}"] = process.argv;
// Written by e2e-check.ts, which has the same types.
const { mode, ...rest } = JSON.parse(options) as RunOptions;
const { shop, photon } = JSON.parse(secrets) as Secrets;
if (mode.kind !== "practice" && shop !== undefined) mode.shopRegistration = { clientId: "browsernet-client", clientSecret: new Secret(shop) };
if (mode.photon && photon !== undefined) mode.photon = { ...mode.photon, apiKey: new Secret(photon) };
await runUntilSignal({ ...rest, mode });
