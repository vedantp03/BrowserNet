import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { CONSOLE_CHALLENGE } from "@browsernet/contracts/console-key";
import { listenOnLocalhost, requireFree } from "./loopback.ts";
import { withoutSecrets } from "./settings.ts";

const CONSOLE_DIR = resolve(import.meta.dirname, "../../console");
/** What the built console is made from. */
const SOURCES = ["app", "components", "lib", "next.config.ts", "package.json", "proxy.ts", "../../packages/contracts/src", "../../package-lock.json"];
const START_LIMIT_MS = 60_000;

const WITH_PARENT = new URL("with-parent.mjs", import.meta.url).href;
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

/** Whether the console answers. It is told no secret, because this asks whatever is on that port. */
const isUp = (port: number, signIn: ConsoleAccess["signIn"]): Promise<boolean> =>
  fetch(`http://127.0.0.1:${port}${signIn === "phone" ? "/sign-in" : ""}`, { signal: AbortSignal.timeout(2_000), redirect: "manual" }).then(
    (response) => (signIn === "phone" ? response.status === 200 : response.status === 401 && response.headers.get("www-authenticate") === CONSOLE_CHALLENGE),
    () => false,
  );

export interface ConsoleProcess {
  /** Settles when the console has ended, whoever ended it. */
  ended: Promise<void>;
  stop(): Promise<void>;
}

export type ConsoleAccess =
  /** For one owner. The console reads their token from the file. In its environment, other programs could see it. */
  | { signIn: "password"; credentialsFile: string }
  /** For many people. The console knows no secret of its own, and passes on what each browser has. */
  | { signIn: "phone"; /** Where people find it when it is on the internet. */ publicUrl: string | null };

export type ConsoleOptions = ConsoleAccess & {
  port: number;
  apiUrl: string;
  signal: AbortSignal;
  say: (line: string) => void;
};

/** Runs the owner's console beside the API, after building it when its source has changed. */
export async function startConsole({ port, apiUrl, signal, say, ...access }: ConsoleOptions): Promise<ConsoleProcess> {
  // A token that was set for some other BrowserNet would win over the file, and the console has no use for the secrets.
  const inherited = withoutSecrets(process.env);
  const forAccess = access.signIn === "phone" ? { BROWSERNET_SIGN_IN: "phone", BROWSERNET_PUBLIC_URL: access.publicUrl ?? "" } : { BROWSERNET_SIGN_IN: "password", BROWSERNET_PUBLIC_URL: "", BROWSERNET_CREDENTIALS_FILE: access.credentialsFile };

  function run(args: string[], isStaying: boolean) {
    const child = spawn(process.execPath, [...(isStaying ? ["--import", WITH_PARENT] : []), next, ...args], {
      cwd: CONSOLE_DIR,
      env: { ...inherited, BROWSERNET_API_URL: apiUrl, ...forAccess, NEXT_TELEMETRY_DISABLED: "1" },
      stdio: [isStaying ? "pipe" : "ignore", "pipe", "pipe"],
    });
    // Also when this program ends without cleaning up.
    const endWithUs = (): void => void child.kill("SIGTERM");
    process.once("exit", endWithUs);
    let output = "";
    const keep = (chunk: Buffer): void => void (output = (output + chunk.toString("utf8")).slice(-4_000));
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const ended = once(child, "exit").then(
      () => undefined,
      () => undefined,
    );
    void ended.then(() => process.off("exit", endWithUs));
    return { child, ended, output: () => output };
  }

  if (!(await isBuilt())) {
    say("Building the console. This happens once after each change to it.");
    const build = run(["build"], false);
    const onAbort = () => void build.child.kill("SIGTERM");
    signal.addEventListener("abort", onAbort, { once: true });
    await build.ended;
    signal.removeEventListener("abort", onAbort);
    signal.throwIfAborted();
    if (build.child.exitCode !== 0) throw new Error(`The console could not be built.\n${build.output()}`);
  }

  const { opened: server, close } = await listenOnLocalhost(port, async () => {
    await requireFree(port);
    const started = run(["start", "-H", "127.0.0.1", "-p", String(port)], true);
    const deadline = performance.now() + START_LIMIT_MS;
    while (!(await isUp(port, access.signIn))) {
      const why = signal.aborted ? "It was stopped" : started.child.exitCode !== null ? `The console could not start.\n${started.output()}` : performance.now() > deadline ? "The console did not start in time." : null;
      if (why !== null) {
        started.child.kill("SIGTERM");
        await started.ended;
        throw new Error(why);
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    // Another program may have answered on this port, while the console itself could not have it.
    if (started.child.exitCode !== null) throw new Error(`The console could not start.\n${started.output()}`);
    return started;
  });
  return {
    ended: server.ended,
    async stop() {
      server.child.kill("SIGTERM");
      await server.ended;
      await close();
    },
  };
}
