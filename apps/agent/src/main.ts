import { fileURLToPath } from "node:url";
import { plainLine } from "./plain.ts";
import { run } from "./run.ts";

/** Written in front of this program by the BrowserNet that hands it out. */
const from: unknown = Reflect.get(globalThis, "BROWSERNET_URL");
const stop = new AbortController();
// Any more of them are ignored, because it still has to put back what it has begun to change, and to end the agent.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => stop.abort(new Error("stopped")));
// A window that is closed takes these along, and that is no reason to leave without it either.
for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);

try {
  process.exitCode = await run({ args: process.argv.slice(2), defaultUrl: typeof from === "string" ? from : null, file: fileURLToPath(import.meta.url), env: process.env, signal: stop.signal });
} catch (error) {
  console.error(plainLine(`Something went wrong: ${error instanceof Error ? error.message : "unknown error"}`));
  process.exitCode = 1;
}
// The terminal would keep it open.
process.exit();
