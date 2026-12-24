import { plainLine } from "./plain.ts";
import { run } from "./run.ts";

/** Written in front of this program by the BrowserNet that hands it out. */
const from: unknown = Reflect.get(globalThis, "BROWSERNET_URL");
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => stop.abort(new Error("stopped")));

try {
  process.exitCode = await run({ args: process.argv.slice(2), defaultUrl: typeof from === "string" ? from : null, env: process.env, signal: stop.signal });
} catch (error) {
  console.error(plainLine(`Something went wrong: ${error instanceof Error ? error.message : "unknown error"}`));
  process.exitCode = 1;
}
// The terminal would keep it open.
process.exit();
