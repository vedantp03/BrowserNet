/** Starts BrowserNet as `npm start` does, with the options in the first argument. Its own process, so that stopping it is tested too. */
import { type RunOptions, runUntilSignal } from "../../api/src/run.ts";

const [, , options = ""] = process.argv;
// Written by e2e-check.ts, which has the same type.
await runUntilSignal(JSON.parse(options) as RunOptions);
