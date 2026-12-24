import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import type { Secret } from "@browsernet/contracts";
import type { Database, Sql } from "@browsernet/core";
import { z } from "zod";
import type { SecretFile } from "@browsernet/contracts/secret-file";

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const FORMAT = "v1";

/** For what is in the database and must not be readable for whoever gets hold of a copy of it. All of it hangs on one key. */
export interface Vault {
  /** Encrypts for one place. Moved to another place, it does not open. */
  seal(place: string, text: string): string;
  /** Throws when it was sealed for another place or with another key, or was changed. */
  open(place: string, sealed: string): string;
  /** The same for a whole file. */
  sealBytes(place: string, bytes: Buffer): Buffer;
  openBytes(place: string, sealed: Buffer): Buffer;
  /** The same for the same text, and useless without the key. For finding something without storing it. */
  fingerprint(kind: string, text: string): string;
  /** Another secret, for one purpose. */
  derive(purpose: string): string;
}

export function isVaultKey(key: string): boolean {
  return /^[A-Za-z0-9+/_-]{43}=?$/.test(key) && Buffer.from(key, "base64").length === KEY_BYTES;
}

export const newVaultKey = (): string => randomBytes(KEY_BYTES).toString("base64url");

/** What is saved was sealed with another key or for another place, or it was changed. */
export class SealError extends Error {}

export function createVault(key: Secret): Vault {
  if (!isVaultKey(key.reveal())) throw new Error("The secret key must be 32 random bytes in Base64. This makes one: openssl rand -base64 32");
  const root = Buffer.from(key.reveal(), "base64");
  const subkey = (purpose: string): Buffer => Buffer.from(hkdfSync("sha256", root, "", `browsernet ${purpose}`, KEY_BYTES));

  function sealBytes(place: string, bytes: Buffer): Buffer {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", subkey(`seal ${place}`), nonce, { authTagLength: TAG_BYTES }).setAAD(Buffer.from(place));
    const body = [cipher.update(bytes), cipher.final()];
    return Buffer.concat([nonce, cipher.getAuthTag(), ...body]);
  }
  function openBytes(place: string, sealed: Buffer): Buffer {
    try {
      const decipher = createDecipheriv("aes-256-gcm", subkey(`seal ${place}`), sealed.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES }).setAAD(Buffer.from(place));
      decipher.setAuthTag(sealed.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
      return Buffer.concat([decipher.update(sealed.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]);
    } catch (error) {
      throw new SealError("Something that was saved cannot be opened with this secret key", { cause: error });
    }
  }

  return {
    sealBytes,
    openBytes,
    seal: (place, text) => `${FORMAT}.${sealBytes(place, Buffer.from(text, "utf8")).toString("base64url")}`,
    open(place, sealed) {
      const [format, encoded = ""] = sealed.split(".");
      if (format !== FORMAT) throw new SealError("Something that was saved cannot be opened with this secret key");
      return openBytes(place, Buffer.from(encoded, "base64url")).toString("utf8");
    },
    fingerprint: (kind, text) => createHmac("sha256", subkey(`fingerprint ${kind}`)).update(text, "utf8").digest("hex"),
    derive: (purpose) => subkey(`derive ${purpose}`).toString("base64url"),
  };
}

const KEPT_TABLE = "CREATE TABLE IF NOT EXISTS kept (name text PRIMARY KEY, body text NOT NULL)";
const RowSchema = z.object({ body: z.string() });

/** The table that `keptIn` needs. */
export async function createKept(sql: Sql): Promise<void> {
  await sql.query(KEPT_TABLE);
}

/** Saves one value inside a transaction, in the area that it is in. */
export async function putKept(sql: Sql, vault: Vault, area: string, name: string, value: unknown): Promise<void> {
  await sql.query("INSERT INTO kept (name, body) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET body = excluded.body", [name, vault.seal(`${area}/${name}`, JSON.stringify(value))]);
}

/** Reads one value inside a transaction, in the area that it is in. Null when nothing is saved. */
export async function getKept(sql: Sql, vault: Vault, area: string, name: string): Promise<unknown> {
  const [row] = await sql.query("SELECT body FROM kept WHERE name = $1", [name]);
  return row === undefined ? null : JSON.parse(vault.open(`${area}/${name}`, RowSchema.parse(row).body));
}

/** What `createSecretFile` does with files, in an encrypted table of one area of the database. */
export function keptIn(database: Database, vault: Vault, area: string): (name: string) => SecretFile {
  return (name) => {
    let last: Promise<unknown> = Promise.resolve();
    /** One write at a time, so that the newest value is also the last one written. */
    function inTurn(work: () => Promise<unknown>): Promise<void> {
      const turn = last.then(work, work);
      last = turn.catch(() => undefined);
      return turn.then(() => undefined);
    }
    return {
      load: () => getKept(database, vault, area, name),
      save(value) {
        // Now, because the value may change before its turn comes.
        const body = structuredClone(value);
        return inTurn(() => putKept(database, vault, area, name, body));
      },
      clear: () => inTurn(() => database.query("DELETE FROM kept WHERE name = $1", [name])),
    };
  };
}
