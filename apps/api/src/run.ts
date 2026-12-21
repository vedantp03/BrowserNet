import { resolve } from "node:path";
import { loadOrCreateCredentials } from "./credentials.ts";
import { startStack, type Stack, type StackOptions } from "./stack.ts";

const SHUTDOWN_LIMIT_MS = 20_000;

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : "unknown reason");

/** Runs the stack in this process until SIGINT or SIGTERM. A second signal stops it without cleaning up. */
export async function runUntilSignal(options: Omit<StackOptions, "credentials" | "dataDir"> & { dataDir: string }): Promise<void> {
  const credentialsPath = resolve(options.dataDir, "credentials.json");
  let starting: Promise<Stack> | undefined;
  let stopping = false;

  async function shutDown(): Promise<void> {
    if (stopping) {
      console.error("Stopping at once.");
      process.exit(1);
    }
    stopping = true;
    console.log("Shutting down.");
    // Unreferenced, so it only fires when something keeps the process alive that should not.
    setTimeout(() => {
      console.error("Shutdown took too long.");
      process.exit(1);
    }, SHUTDOWN_LIMIT_MS).unref();
    try {
      // A signal during startup waits for the start to finish, because half a stack cannot be closed from here.
      const stack = await starting?.catch(() => undefined);
      await stack?.close();
    } catch (error) {
      console.error(`Shutdown was not clean: ${reasonOf(error)}`);
      process.exitCode = 1;
    }
  }
  const onSignal = () => void shutDown();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    const credentials = await loadOrCreateCredentials(credentialsPath);
    if (stopping) return;
    starting = startStack({ ...options, dataDir: resolve(options.dataDir, "db"), credentials });
    const { apiUrl, sandbox } = await starting;
    console.log(`BrowserNet API: ${apiUrl}`);
    console.log(`Sandbox shop: ${sandbox.sandboxOrigin}`);
    if (options.wallet === "link-test") console.log("Wallet: Link in test mode. Every purchase also needs your approval in Link.");
    console.log(`Credentials: ${credentialsPath}`);
  } catch (error) {
    console.error(`BrowserNet did not start: ${reasonOf(error)}`);
    process.exitCode = 1;
  }
}
