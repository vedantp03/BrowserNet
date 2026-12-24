import { spawn } from "node:child_process";

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_ERRORS_LENGTH = 2_000;
const KILL_AFTER_MS = 3_000;
/** What it has written arrives within this time after its end. */
const REST_MS = 1_000;

export interface Finished {
  code: number | null;
  stdout: string;
  /** The end of what it wrote to stderr. */
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  /** On top of the environment that the program gets anyway. */
  env?: Record<string, string>;
  input?: string;
  signal: AbortSignal;
}

/** Rejects with an error whose code is ENOENT when the program is not there. */
export type Runner = (args: string[], options: RunOptions) => Promise<Finished>;

export const isMissing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";
/** There is something by that name, and it cannot be run. */
export const isNoProgram = (error: unknown): boolean => error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "ENOEXEC");

/** Resolves when the program has ended, also after an abort, so that nothing of it is left running. */
export const createRunner =
  ([program = "", ...first]: string[], environment: NodeJS.ProcessEnv): Runner =>
  (args, { cwd, env, input = "", signal }) =>
    new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const child = spawn(program, [...first, ...args], { ...(cwd !== undefined && { cwd }), env: { ...environment, ...env }, stdio: ["pipe", "pipe", "pipe"], detached: true });
      let [stdout, stderr] = ["", ""];
      let killer: NodeJS.Timeout | undefined;
      let rest: NodeJS.Timeout | undefined;
      /** With whatever it started itself, which a program that is killed leaves behind. */
      const kill = (how: NodeJS.Signals): void => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, how);
        } catch {
          // It is gone already.
        }
      };
      const end = (): void => {
        kill("SIGTERM");
        killer ??= setTimeout(() => kill("SIGKILL"), KILL_AFTER_MS);
      };
      const onExit = (): void => kill("SIGKILL");
      signal.addEventListener("abort", end, { once: true });
      process.once("exit", onExit);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        if (stdout.length > MAX_OUTPUT_BYTES) end();
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-MAX_ERRORS_LENGTH)));
      const settle = (finish: () => void): void => {
        clearTimeout(killer);
        clearTimeout(rest);
        signal.removeEventListener("abort", end);
        process.off("exit", onExit);
        finish();
      };
      child.once("error", (error) => settle(() => reject(error)));
      child.once("close", (code) => settle(() => (signal.aborted ? reject(signal.reason) : resolve({ code, stdout, stderr }))));
      child.once("exit", () => {
        // Something that it has left running may hold these open for as long as it likes.
        rest = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
        }, REST_MS);
      });
      // It may end before it has read everything.
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
    });
