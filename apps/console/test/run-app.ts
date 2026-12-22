/** Starts BrowserNet as `npm start` does, with the options in the first argument. Its own process, so that stopping it is tested too. */
import { Secret } from "@browsernet/contracts";
import { type RunOptions, runUntilSignal } from "../../api/src/run.ts";

const [, , options = "", clientSecret] = process.argv;
// Written by e2e-check.ts, which has the same type.
const parsed = JSON.parse(options) as RunOptions;
if (parsed.mode.kind === "live" && clientSecret !== undefined) parsed.mode.shopRegistration = { clientId: "browsernet-client", clientSecret: new Secret(clientSecret) };
await runUntilSignal(parsed);
