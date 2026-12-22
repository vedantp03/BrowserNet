import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { readdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { CONSOLE_CHALLENGE } from "@browsernet/contracts/console-key";

const CONSOLE_DIR = resolve(import.meta.dirname, "../../console");
/** What the built console is made from. */
const SOURCES = ["app", "components", "lib", "next.config.ts", "package.json", "proxy.ts", "../../packages/contracts/src", "../../package-lock.json"];
const START_LIMIT_MS = 60_000;

const next = createRequire(import.meta.url).resolve("next/dist/bin/next");

async function newestChange(path: string): Promise<number> {
  const info = await stat(path);
  if (!info.isDirectory()) return info.mtimeMs;
  const entries = await readdir(path);
  // A directory's own time covers the files that were removed from it.
  return Math.max(info.mtimeMs, ...(await Promise.all(entries.map((entry) => newestChange(join(path, entry))))));
}

async function isBuilt(): Promise<boolean> {
  const built = await stat(join(CONSOLE_DIR, ".next/BUILD_ID")).catch(() => null);
  if (built === null) return false;
  const changes = await Promise.all(SOURCES.map((source) => newestChange(join(CONSOLE_DIR, source))));
  return Math.max(...changes) < built.mtimeMs;
}

/** Browsers try both addresses for localhost, so another program on either of them could answer in the console's place. */
async function requireFree(port: number): Promise<void> {
  for (const host of ["127.0.0.1", "::1"]) {
    const probe = createServer();
    const code = await new Promise<string | null>((done) => {
      probe.once("error", (error) => done("code" in error ? String(error.code) : "unknown"));
      probe.listen({ port, host, exclusive: true }, () => done(null));
    });
    if (code === null) await new Promise<void>((done) => probe.close(() => done()));
    // Some computers have no IPv6. Then nothing can answer there either.
    else if (code === "EADDRINUSE") throw new Error(`Another program already uses port ${port}, where the console should run. Maybe BrowserNet is running already.`);
  }
}

/** Whether the console answers. It is not told the password, because this asks whatever is on that port. */
const isUp = (url: string): Promise<boolean> =>
  fetch(url, { signal: AbortSignal.timeout(2_000) }).then(
    (response) => response.status === 401 && response.headers.get("www-authenticate") === CONSOLE_CHALLENGE,
    () => false,
  );

export interface ConsoleProcess {
  url: string;
  /** Settles when the console has ended, whoever ended it. */
  ended: Promise<void>;
  stop(): Promise<void>;
}

export interface ConsoleOptions {
  port: number;
  apiUrl: string;
  /** The console reads the owner's token from here. In its environment, other programs could see it. */
  credentialsFile: string;
  signal: AbortSignal;
  say: (line: string) => void;
}

/** Runs the owner's console beside the API, after building it when its source has changed. */
export async function startConsole({ port, apiUrl, credentialsFile, signal, say }: ConsoleOptions): Promise<ConsoleProcess> {
  // A token that was set for some other BrowserNet would win over the file, and the console has no use for the secret.
  const { BROWSERNET_OWNER_TOKEN: _other, SHOP_CLIENT_SECRET: _secret, ...inherited } = process.env;

  function run(args: string[]) {
    const child = spawn(process.execPath, [next, ...args], {
      cwd: CONSOLE_DIR,
      env: { ...inherited, BROWSERNET_API_URL: apiUrl, BROWSERNET_CREDENTIALS_FILE: credentialsFile, NEXT_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const keep = (chunk: Buffer): void => void (output = (output + chunk.toString("utf8")).slice(-4_000));
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const ended = once(child, "exit").then(
      () => undefined,
      () => undefined,
    );
    return { child, ended, output: () => output };
  }

  if (!(await isBuilt())) {
    say("Building the console. This happens once after each change to it.");
    const build = run(["build"]);
    const onAbort = () => void build.child.kill("SIGTERM");
    signal.addEventListener("abort", onAbort, { once: true });
    await build.ended;
    signal.removeEventListener("abort", onAbort);
    signal.throwIfAborted();
    if (build.child.exitCode !== 0) throw new Error(`The console could not be built.\n${build.output()}`);
  }

  await requireFree(port);
  const server = run(["start", "-H", "127.0.0.1", "-p", String(port)]);
  const stop = async (): Promise<void> => {
    server.child.kill("SIGTERM");
    await server.ended;
  };
  const url = `http://localhost:${port}`;
  const deadline = performance.now() + START_LIMIT_MS;
  while (!(await isUp(url))) {
    const why = signal.aborted ? "It was stopped" : server.child.exitCode !== null ? `The console could not start.\n${server.output()}` : performance.now() > deadline ? "The console did not start in time." : null;
    if (why !== null) {
      await stop();
      throw new Error(why);
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  // Another program may have answered on this port, while the console itself could not have it.
  if (server.child.exitCode !== null) throw new Error(`The console could not start.\n${server.output()}`);
  return { url, ended: server.ended, stop };
}
