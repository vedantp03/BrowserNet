import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, rm, rmdir, stat } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Of the address of a socket, on macOS. */
const MAX_PATH_BYTES = 103;
/** Clearing up takes a moment, so whoever has not finished by then was killed. */
const CLEARING_MS = 5_000;
const RETRY_MS = 20;

const codeOf = (error: unknown): unknown => (error instanceof Error && "code" in error ? error.code : null);

/** Whether somebody listens there. "left" when only the file is there, and nobody else can listen before that is gone. */
function look(path: string): Promise<"taken" | "left" | "free"> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => (socket.destroy(), resolve("taken")));
    socket.once("error", (error) => resolve(codeOf(error) === "ENOENT" ? "free" : "left"));
  });
}

/** Two that clear up at once could take away what the faster one of them has just put there. */
async function clearUp(path: string): Promise<void> {
  const lock = `${path}.lock`;
  try {
    await mkdir(lock);
  } catch (error) {
    if (codeOf(error) !== "EEXIST") throw error;
    const since = await stat(lock).then(({ mtimeMs }) => mtimeMs, () => Date.now());
    if (Date.now() - since > CLEARING_MS) await rmdir(lock).catch(() => undefined);
    return void (await sleep(RETRY_MS));
  }
  try {
    if ((await look(path)) === "left") await rm(path, { force: true });
  } finally {
    await rmdir(lock);
  }
}

/** Null when something is there already, which may be left over. */
async function listenAt(path: string): Promise<Server | null> {
  const server = createServer((socket) => socket.end());
  server.listen(path);
  try {
    await once(server, "listening");
  } catch (error) {
    if (codeOf(error) === "EADDRINUSE" || codeOf(error) === "EEXIST") return null;
    throw error;
  }
  server.unref();
  return server;
}

/** Others may write into the folder for temporary files, and could stand in for the one that is looked for here. */
async function ownTemporaryFolder(): Promise<string> {
  const { uid } = userInfo();
  const folder = join(tmpdir(), `browsernet-${uid}`);
  await mkdir(folder, { mode: 0o700 }).catch((error: unknown) => {
    if (codeOf(error) !== "EEXIST") throw error;
  });
  const found = await lstat(folder);
  if (!found.isDirectory() || found.uid !== uid || (found.mode & 0o077) !== 0) throw new Error(`${folder} belongs to somebody else. Delete it, or set BROWSERNET_AGENT_HOME to a folder with a shorter name`);
  return folder;
}

async function socketPath(folder: string, name: string): Promise<string> {
  const file = `${createHash("sha256").update(join(folder, name)).digest("hex").slice(0, 12)}.sock`;
  const path = join(folder, file);
  return Buffer.byteLength(path) <= MAX_PATH_BYTES ? path : join(await ownTemporaryFolder(), file);
}

/**
 * Two of them would share a sign-in and take texts from each other. Null when another one is running. The
 * socket ends with this process however that ends, which a file with a number in it would not.
 */
export async function beTheOnlyOne(folder: string, name: string): Promise<Server | null> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const path = await socketPath(folder, name);
  for (;;) {
    const server = await listenAt(path);
    if (server !== null) return server;
    const state = await look(path);
    if (state === "taken") return null;
    if (state === "left") await clearUp(path);
  }
}
