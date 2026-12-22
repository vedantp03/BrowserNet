import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";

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
