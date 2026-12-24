import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { Secret } from "@browsernet/contracts";
import { CONSOLE_USER, consolePassword } from "@browsernet/contracts/console-key";
import { openPglite, openPostgres } from "@browsernet/core";
import { type ConsoleAccess, startConsole } from "./console-process.ts";
import { type Credentials, loadOrCreateCredentials, loadOrCreateSharedKey } from "./credentials.ts";
import { type Live, type LiveOptions, startLive } from "./live.ts";
import { requireFree } from "./loopback.ts";
import { openInBrowser, writeConsoleOpener } from "./open-console.ts";
import type { PhoneFiles } from "./phone.ts";
import { createSecretFile, type SecretFile } from "./secret-file.ts";
import { DEFAULT_API_PORT } from "./serve.ts";
import { type SharedOptions, startShared } from "./shared.ts";
import { type Stack, type StackOptions, startStack } from "./stack.ts";

const SHUTDOWN_LIMIT_MS = 20_000;
const LINGER_MS = 1_000;

/** Several addresses of one server fail together, and only the single errors say why. */
const reasonOf = (error: unknown): string => {
  if (error instanceof AggregateError && error.message === "") return reasonOf(error.errors[0]);
  return error instanceof Error ? error.message : "unknown reason";
};

type Kept = "credentials" | "dataDir" | "agentsFile" | "textsFile" | "helperFile" | "helperHome" | "accountFile" | "phoneFiles" | "consoleUrl";

export interface RunOptions {
  /** Purchases, credentials and connected agents are kept here. Real purchases never share a database with others. */
  dataDir: string;
  /** Where the owner's console runs. Null when somebody else starts it. */
  consolePort: number | null;
  /** Whether to show the console in the owner's browser once it runs. */
  openBrowser: boolean;
  mode: ({ kind: "live" } & Omit<LiveOptions, Kept>) | ({ kind: "practice" } & Omit<StackOptions, Kept>) | SharedMode;
}

/** For many people, who sign in with their phones. */
type SharedMode = { kind: "shared"; /** Where the accounts are kept. In the data directory when left out. */ databaseUrl?: string; /** Kept in the data directory when left out. */ key?: Secret } & Omit<SharedOptions, "key" | "database" | "consoleUrl">;

/** Next to the data of every mode, because people only have one way in. */
export const SHARED_KEY_FILE = "shared-key.json";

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
    // Everything is saved and closed. What is left is a connection whose other end does not answer any more.
    setTimeout(() => process.exit(), LINGER_MS).unref();
  }
  const onSignal = () => void shutDown();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  async function startForMany({ kind: _, key, databaseUrl, ...options }: SharedMode): Promise<void> {
    const secret = key ?? new Secret((await loadOrCreateSharedKey(file(SHARED_KEY_FILE))).secretKey);
    const isPlay = options.playMoney === true;
    const database = databaseUrl === undefined ? await openPglite({ dataDir: file(isPlay ? "shared-play-db" : "shared-db") }) : openPostgres({ connectionString: databaseUrl });
    const shared = await startShared({ ...options, key: secret, database, ...(consolePort !== null && { consoleUrl: `http://localhost:${consolePort}` }) });
    closers.push(() => shared.close());
    if (stopping.signal.aborted) return;
    await openConsole({ apiUrl: shared.apiUrl, signIn: "phone" });
    console.log(`BrowserNet is ready for many people. It works with real stores and their real prices, ${isPlay ? "but pays with play money: nothing is really bought" : "and each owner pays there"}.`);
    if (consolePort !== null) console.log(`People sign in here: http://localhost:${consolePort}`);
    console.log("Make an invitation for somebody new in another window: npm run invite");
    console.log(`Agents connect to: ${shared.apiUrl}/mcp`);
    if (consolePort !== null && openBrowser) openInBrowser(`http://localhost:${consolePort}`);
  }

  /** Runs the console, and stops everything when it ends. */
  async function openConsole(access: { apiUrl: string } & ConsoleAccess): Promise<void> {
    if (consolePort === null) return;
    const running = await startConsole({ port: consolePort, ...access, signal: stopping.signal, say: (line) => console.log(line) });
    closers.push(() => running.stop());
    void running.ended.then(() => {
      if (stopping.signal.aborted) return;
      console.error("The console stopped, so BrowserNet stops too.");
      process.exitCode = 1;
      void shutDown();
    });
  }

  function open(mode: Exclude<RunOptions["mode"], SharedMode>, credentials: Credentials): Promise<Live | Stack> {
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
    // Before a database is opened. Two programs on the same files lose what either of them writes.
    await requireFree((mode.kind === "practice" ? mode.ports?.api : mode.port) ?? DEFAULT_API_PORT);
    if (mode.kind === "shared") return startForMany(mode);
    const credentials = await loadOrCreateCredentials(file("credentials.json"));
    if (stopping.signal.aborted) return;
    const stack = await open(mode, credentials);
    closers.push(() => stack.close());
    if (stopping.signal.aborted) return;
    await openConsole({ apiUrl: stack.apiUrl, signIn: "password", credentialsFile: file("credentials.json") });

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
