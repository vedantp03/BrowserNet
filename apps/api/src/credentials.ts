import { randomBytes, randomUUID } from "node:crypto";
import { chmod, link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";

const CredentialsSchema = z.object({ ownerToken: z.string().min(32), agentKey: z.string().min(32) });
export type Credentials = z.infer<typeof CredentialsSchema>;

export function createCredentials(): Credentials {
  const token = () => randomBytes(32).toString("base64url");
  return { ownerToken: `bn_owner_${token()}`, agentKey: `bn_agent_${token()}` };
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Reads the credentials, or creates random ones on the first run. Only the current user can read the file. */
export async function loadOrCreateCredentials(path: string): Promise<Credentials> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const fresh = createCredentials();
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
    return CredentialsSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch {
    // The parse error could quote the file, and with it a secret.
    throw new Error(`${path} is not a valid credentials file. Delete it to have new credentials created.`);
  }
}
