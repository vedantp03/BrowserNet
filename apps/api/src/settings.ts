import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";

const SECRETS = ["BROWSERNET_OWNER_TOKEN", "BROWSERNET_SECRET_KEY", "BROWSERNET_DATABASE_URL", "SHOP_CLIENT_SECRET", "PHOTON_API_KEY"];

/** What a program that BrowserNet starts may see of its environment. */
export function withoutSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const rest = { ...env };
  for (const name of SECRETS) delete rest[name];
  return rest;
}

/**
 * The settings in the file, with what is set in the environment on top. The file's values are not put into
 * `process.env`, where every program that BrowserNet starts would get to see its secrets.
 */
export async function readSettings(path: string, env: Record<string, string | undefined>): Promise<Record<string, string | undefined>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return env;
    throw error;
  }
  return { ...parseEnv(text), ...env };
}
