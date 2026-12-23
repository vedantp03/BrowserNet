import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { CONSOLE_USER, consolePassword } from "@browsernet/contracts/console-key";
import { startConsole } from "./console-process.ts";
import { type Credentials, loadOrCreateCredentials } from "./credentials.ts";
import { type Live, type LiveOptions, startLive } from "./live.ts";
import { openInBrowser, writeConsoleOpener } from "./open-console.ts";
import type { PhoneFiles } from "./phone.ts";
import { createSecretFile, type SecretFile } from "./secret-file.ts";
import { type Stack, type StackOptions, startStack } from "./stack.ts";

const SHUTDOWN_LIMIT_MS = 20_000;

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : "unknown reason");

type Kept = "credentials" | "dataDir" | "agentsFile" | "textsFile" | "helperFile" | "helperHome" | "accountFile" | "phoneFiles" | "consoleUrl";

export interface RunOptions {
  /** Purchases, credentials and connected agents are kept here. Real purchases never share a database with others. */
  dataDir: string;
  /** Where the owner's console runs. Null when somebody else starts it. */
  consolePort: number | null;
  /** Whether to show the console in the owner's browser once it runs. */
  openBrowser: boolean;
  mode: ({ kind: "live" } & Omit<LiveOptions, Kept>) | ({ kind: "practice" } & Omit<StackOptions, Kept>);
}

/** Runs BrowserNet in this process until SIGINT or SIGTERM. A second signal stops it without cleaning up. */
export async function runUntilSignal({ dataDir, consolePort, openBrowser, mode }: RunOptions): Promise<void> {
  const file = (name: string): string => resolve(dataDir, name);
  const stopping = new AbortController();
  const closers: (() => Promise<void>)[] = [];
  let starting: Promise<void> = Promise.resolve();

  async function shutDown(): Promise<void> {
    if (stopping.signal.aborted) {
      console.error("Stopping at once.");
      process.exit(1);
    }
    stopping.abort(new Error("It was stopped"));
    console.log("Shutting down.");
    // Unreferenced, so it only fires when something keeps the process alive that should not.
    setTimeout(() => {
      console.error("Shutdown took too long.");
      process.exit(1);
    }, SHUTDOWN_LIMIT_MS).unref();
    // A signal during startup waits for the start to finish, because half a stack cannot be closed from here.
    await starting.catch(() => undefined);
    for (const close of closers.splice(0).toReversed()) {
      try {
        await close();
      } catch (error) {
        console.error(`Shutdown was not clean: ${reasonOf(error)}`);
        process.exitCode = 1;
      }
    }
  }
  const onSignal = () => void shutDown();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  function open(credentials: Credentials): Promise<Live | Stack> {
    const kept: { credentials: Credentials; agentsFile: SecretFile; helperFile: SecretFile; phoneFiles: PhoneFiles; consoleUrl?: string } = {
      credentials,
      agentsFile: createSecretFile(file("agents.json")),
      helperFile: createSecretFile(file("text-helper.json")),
      // The owner has one phone, and one agent that answers its texts, in every mode.
      phoneFiles: { account: createSecretFile(file("phone.json")), state: createSecretFile(file("phone-state.json")) },
      ...(consolePort !== null && { consoleUrl: `http://localhost:${consolePort}` }),
    };
    if (mode.kind === "practice") return startStack({ ...mode, ...kept, dataDir: file("db"), textsFile: createSecretFile(file("practice-texts.json")), helperHome: file("practice-text-helper") });
    const prefix = mode.playMoney === true ? "play-" : "";
    return startLive({ ...mode, ...kept, dataDir: file(mode.playMoney === true ? "play-db" : "live-db"), textsFile: createSecretFile(file(`${prefix}texts.json`)), helperHome: file(`${prefix}text-helper`), accountFile: createSecretFile(file("shop-account.json")) });
  }

  async function start(): Promise<void> {
    const credentials = await loadOrCreateCredentials(file("credentials.json"));
    if (stopping.signal.aborted) return;
    const stack = await open(credentials);
    closers.push(() => stack.close());
    if (stopping.signal.aborted) return;
    if (consolePort !== null) {
      const ownersConsole = await startConsole({ port: consolePort, apiUrl: stack.apiUrl, credentialsFile: file("credentials.json"), signal: stopping.signal, say: (line) => console.log(line) });
      closers.push(() => ownersConsole.stop());
      void ownersConsole.ended.then(() => {
        if (stopping.signal.aborted) return;
        console.error("The console stopped, so BrowserNet stops too.");
        process.exitCode = 1;
        void shutDown();
      });
    }

    console.log(`BrowserNet is ready. ${mode.kind === "practice" ? "It only has the practice shop, and no real money moves." : mode.playMoney === true ? "It works with real stores and their real prices, but pays with play money: nothing is really bought." : "It works with real stores, and you pay on the store's own page."}`);
    if (consolePort !== null) console.log(`Open your console: http://localhost:${consolePort}`);
    console.log(`The console asks for a name and a password. Name: ${CONSOLE_USER}  Password: ${consolePassword(credentials.ownerToken)}`);
    console.log(`Agents connect to: ${stack.apiUrl}/mcp`);
    console.log(`BrowserNet API: ${stack.apiUrl}`);
    if ("sandbox" in stack) console.log(`Practice shop: ${stack.sandbox.sandboxOrigin}`);
    if (mode.kind === "practice" && mode.wallet === "link-test") console.log("Wallet: Link in test mode. Every purchase also needs your approval in Link.");
    console.log(`Credentials: ${file("credentials.json")}`);
    if (consolePort !== null && openBrowser) {
      const opener = file("open-console.html");
      closers.push(() => rm(opener, { force: true }));
      await writeConsoleOpener(opener, `http://localhost:${consolePort}`, credentials.ownerToken);
      openInBrowser(opener);
    }
  }

  starting = start();
  try {
    await starting;
  } catch (error) {
    if (stopping.signal.aborted) return;
    console.error(`BrowserNet did not start: ${reasonOf(error)}`);
    process.exitCode = 1;
    await Promise.allSettled(closers.splice(0).toReversed().map((close) => close()));
  }
}
