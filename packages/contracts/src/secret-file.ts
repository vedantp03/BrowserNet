import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Keeps one JSON value that only the current user may read. */
export interface SecretFile {
  /** Null when nothing is saved, undefined when what is saved is not JSON. */
  load(): Promise<unknown>;
  save(value: unknown): Promise<void>;
  clear(): Promise<void>;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function createSecretFile(path: string): SecretFile {
  let last: Promise<unknown> = Promise.resolve();
  /** One write at a time, so that the newest value is also the last one written. */
  function inTurn(work: () => Promise<void>): Promise<void> {
    const turn = last.then(work, work);
    last = turn.catch(() => undefined);
    return turn;
  }

  return {
    async load() {
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
      try {
        return JSON.parse(text);
      } catch {
        return undefined;
      }
    },
    save(value) {
      const text = `${JSON.stringify(value, null, 2)}\n`;
      return inTurn(async () => {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const draft = `${path}.${randomUUID()}.tmp`;
        try {
          await writeFile(draft, text, { flag: "wx", mode: 0o600 });
          // A crash leaves either the old file or the new one, never half of one.
          await rename(draft, path);
        } finally {
          await rm(draft, { force: true });
        }
      });
    },
    clear: () => inTurn(() => rm(path, { force: true })),
  };
}

/** For a BrowserNet that keeps nothing on disk. */
export function createSecretMemory(): SecretFile {
  let text: string | null = null;
  return {
    load: async () => (text === null ? null : JSON.parse(text)),
    async save(value) {
      text = JSON.stringify(value);
    },
    async clear() {
      text = null;
    },
  };
}
