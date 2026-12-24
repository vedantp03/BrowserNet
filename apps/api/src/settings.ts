import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { z } from "zod";

const SECRETS = ["BROWSERNET_OWNER_TOKEN", "BROWSERNET_SECRET_KEY", "BROWSERNET_DATABASE_URL", "BROWSERNET_RESTORE_URL", "SHOP_CLIENT_SECRET", "PHOTON_API_KEY", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"];

/** The address of a Postgres database that BrowserNet has for itself. */
export const DatabaseUrlSchema = z
  .string()
  .trim()
  .regex(/^postgres(?:ql)?:\/\//, "must begin with postgres://")
  // What Postgres itself says about these would not name the setting.
  .refine((url) => (URL.parse(url)?.hostname ?? "") !== "", "must be an address such as postgres://user:password@host/database, with special characters in the password written as %23 for #, %2F for / and so on")
  // The poolers of Fly.io, Neon and Supabase. They would hand the lock that keeps a second BrowserNet out to anybody.
  .refine((url) => !/^pgbouncer\.|pooler/.test(URL.parse(url)?.hostname ?? ""), "must be the direct address of the database, not the pooled one");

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
