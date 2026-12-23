import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { consoleEntrance } from "@browsernet/contracts/console-key";
import { withoutSecrets } from "./settings.ts";

/**
 * Writes a page that opens the console with its password filled in. Only the current user can read it, and
 * that user can read the owner's token too. A command line would show the password to every program.
 */
export async function writeConsoleOpener(path: string, consoleUrl: string, ownerToken: string): Promise<void> {
  const address = consoleEntrance(consoleUrl, ownerToken);
  const page = `<!doctype html>\n<html lang="en">\n<meta charset="utf-8">\n<title>Opening BrowserNet</title>\n<meta http-equiv="refresh" content="0;url=${address}">\n<p><a href="${address}">Open your console</a></p>\n</html>\n`;
  const draft = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(draft, page, { flag: "wx", mode: 0o600 });
    await rename(draft, path);
  } finally {
    await rm(draft, { force: true });
  }
}

const OPENERS: Partial<Record<NodeJS.Platform, [string, ...string[]]>> = { darwin: ["open"], linux: ["xdg-open"], win32: ["cmd", "/c", "start", ""] };

/** Shows a file in the owner's browser. When that does not work, they still have the address and the password. */
export function openInBrowser(path: string): void {
  const [command, ...args] = OPENERS[process.platform] ?? [];
  if (command === undefined) return;
  const child = spawn(command, [...args, path], { env: withoutSecrets(process.env), stdio: "ignore", detached: true });
  child.on("error", () => undefined);
  child.unref();
}
