import { randomBytes, randomUUID } from "node:crypto";
import { chmod, link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { isVaultKey, newVaultKey } from "./vault.ts";

const CredentialsSchema = z.object({ ownerToken: z.string().min(32), agentKey: z.string().min(32) });
export type Credentials = z.infer<typeof CredentialsSchema>;

/** For a BrowserNet that many people share. */
const SharedKeySchema = z.object({ secretKey: z.string().refine(isVaultKey) });
export type SharedKey = z.infer<typeof SharedKeySchema>;

export function createCredentials(): Credentials {
  const token = () => randomBytes(32).toString("base64url");
  return { ownerToken: `bn_owner_${token()}`, agentKey: `bn_agent_${token()}` };
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export const loadOrCreateCredentials = (path: string): Promise<Credentials> => loadOrCreate(path, CredentialsSchema, createCredentials, "Delete it to have new credentials created.");

export const loadOrCreateSharedKey = (path: string): Promise<SharedKey> =>
  loadOrCreate(path, SharedKeySchema, () => ({ secretKey: newVaultKey() }), "Without the key that was in it, nobody's account can be opened again.");

/** Reads what the file holds, or creates it with something random on the first run. Only the current user can read it. */
async function loadOrCreate<T>(path: string, schema: z.ZodType<T>, create: () => T, advice: string): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const fresh = create();
  const draft = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(draft, `${JSON.stringify(fresh, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    // Linking a finished file never overwrites and never shows half a file, so two first runs at once agree.
    await link(draft, path);
    return fresh;
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  } finally {
    await rm(draft, { force: true });
  }
  await chmod(path, 0o600);
  try {
    return schema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch {
    // The parse error could quote the file, and with it a secret.
    throw new Error(`${path} is not a valid credentials file. ${advice}`);
  }
}
