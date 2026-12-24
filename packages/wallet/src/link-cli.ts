import { spawn } from "node:child_process";
import { replaceUnseen } from "@browsernet/contracts";
import { WalletError } from "./shared.ts";

export interface CommandOptions {
  timeoutMs: number;
  maxOutputBytes: number;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
}

/** What BrowserNet is set up with, by the start of the name. Some of it is secret, and Link has no use for any of it. */
const OWN_SETTINGS = /^(?:BROWSERNET|SHOP|PHOTON)_/i;

/** Runs a program from an argument array. Implementations must not use a shell or log the output. */
export type CommandRunner = (file: string, args: readonly string[], options: CommandOptions) => Promise<CommandResult>;

export const runCommand: CommandRunner = (file, args, { timeoutMs, maxOutputBytes }) =>
  new Promise((resolve, reject) => {
    // stderr is discarded by the kernel, so nothing the CLI prints there can enter this process.
    const env = { ...process.env };
    for (const name of Object.keys(env)) if (OWN_SETTINGS.test(name)) delete env[name];
    const child = spawn(file, [...args], { env, shell: false, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    const chunks: Buffer[] = [];
    let size = 0;
    let stopped: string | null = null;

    const stop = (reason: string) => {
      stopped ??= reason;
      child.kill("SIGKILL");
      child.stdout.destroy();
    };
    const timer = setTimeout(() => stop("The command timed out"), timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxOutputBytes) stop("The command produced too much output");
      else chunks.push(chunk);
    });
    child.on("error", () => {
      clearTimeout(timer);
      reject(new WalletError("The command could not be started"));
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      if (stopped !== null) reject(new WalletError(stopped));
      else if (exitCode === null) reject(new WalletError("The command was killed"));
      else resolve({ exitCode, stdout: Buffer.concat(chunks).toString("utf8") });
    });
  });

export interface LinkCommand {
  action: "create" | "retrieve" | "cancel";
  id?: string;
  flags?: readonly (readonly [name: `--${string}`, value: string])[];
  test: boolean;
}

/**
 * The only place a Link command line is built. It refuses anything that is not test mode.
 * Only `create` has a `--test` option: the mode is fixed there, and the other commands reject the option.
 */
export function linkArgs(command: LinkCommand): string[] {
  if (command.test !== true) throw new WalletError("Refusing to build a Link command without --test");
  const args = ["spend-request", command.action];
  if (command.id !== undefined) args.push(command.id);
  for (const [name, value] of command.flags ?? []) {
    // A value such as "--force" could be read as another option.
    if (value.startsWith("-")) throw new WalletError(`Refusing a value for ${name} that starts with a dash`);
    args.push(name, value);
  }
  args.push("--format", "json");
  if (command.action === "create") args.push("--test");
  return args;
}

/** Free text inside a `key:value,key:value` argument. The docs give no escaping, so separators are removed. */
export function pairText(text: string, maxLength: number): string {
  return plainText(text.replace(/[,:]/g, " "), maxLength);
}

export function plainText(text: string, maxLength: number): string {
  return replaceUnseen(text, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength)
    .trim();
}
