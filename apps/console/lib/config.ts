import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { OriginSchema, Secret } from "@browsernet/contracts";
import { z } from "zod";

export const DEFAULT_API_URL = "http://localhost:4100";

export type ConsoleConfig =
  /** For one owner, whose token the console has. It is wrapped so that logging it or passing it towards a page cannot print it. */
  | { signIn: "password"; apiUrl: string; ownerToken: Secret }
  /** For many people. The console has no token of its own: each browser brings the one that its owner got for their code. */
  | { signIn: "phone"; apiUrl: string };

export type ConfigProblem =
  | { kind: "token_missing" }
  | { kind: "credentials_unreadable" }
  | { kind: "api_url_invalid" };

export type ConfigResult = { ok: true; config: ConsoleConfig } | { ok: false; problem: ConfigProblem };

/**
 * The token travels to this address, so it must be HTTPS or on this machine. There, the API is at 127.0.0.1.
 * The name localhost could also lead to another program, which listens at [::1].
 */
const ApiUrlSchema = z
  .string()
  .transform((value) => value.replace(/\/$/, "").replace(/^http:\/\/localhost(?=:\d+$|$)/i, "http://127.0.0.1"))
  .pipe(OriginSchema);

const TokenSchema = z.string().regex(/^[\x21-\x7e]+$/);
/** The API also keeps an agent key in this file. The console has no use for it, so it is dropped here. */
const CredentialsFileSchema = z.object({ ownerToken: TokenSchema });
const RootPackageSchema = z.object({ name: z.literal("browsernet") });

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(/* turbopackIgnore: true */ path, "utf8"));
}

/** `next start` may run from the repo root or from apps/console, so look upwards for the root package. */
export async function findRepoRoot(from: string): Promise<string | null> {
  for (let directory = from; ; directory = dirname(directory)) {
    const found = await readJson(join(directory, "package.json")).then(
      (json) => RootPackageSchema.safeParse(json).success,
      () => false,
    );
    if (found) return directory;
    if (dirname(directory) === directory) return null;
  }
}

type CredentialsFile = { kind: "found"; value: z.infer<typeof CredentialsFileSchema> } | { kind: "absent" } | { kind: "unreadable" };

async function defaultCredentialsPath(startDirectory: string): Promise<string | null> {
  const root = await findRepoRoot(startDirectory);
  return root && join(root, ".data", "credentials.json");
}

async function readCredentials(path: string | null): Promise<CredentialsFile> {
  if (path === null) return { kind: "absent" };
  try {
    const parsed = CredentialsFileSchema.safeParse(await readJson(path));
    return parsed.success ? { kind: "found", value: parsed.data } : { kind: "unreadable" };
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return { kind: missing ? "absent" : "unreadable" };
  }
}

/**
 * Environment first, then the file the API writes when it starts. `npm start` names that file, because
 * only the API knows where it keeps its data. Read per request, so a new token is picked up.
 */
export async function loadConfig(env: Record<string, string | undefined>, startDirectory: string): Promise<ConfigResult> {
  const apiUrl = ApiUrlSchema.safeParse(env.BROWSERNET_API_URL || DEFAULT_API_URL);
  // Before any token is looked for. People who sign in with their phones must never be let in as somebody else.
  if (env.BROWSERNET_SIGN_IN === "phone") return apiUrl.success ? { ok: true, config: { signIn: "phone", apiUrl: apiUrl.data } } : { ok: false, problem: { kind: "api_url_invalid" } };

  const envToken = env.BROWSERNET_OWNER_TOKEN || undefined;

  const file: CredentialsFile = envToken ? { kind: "absent" } : await readCredentials(env.BROWSERNET_CREDENTIALS_FILE || (await defaultCredentialsPath(startDirectory)));

  const token = TokenSchema.safeParse(envToken ?? (file.kind === "found" ? file.value.ownerToken : undefined));
  if (!token.success) return { ok: false, problem: { kind: file.kind === "unreadable" ? "credentials_unreadable" : "token_missing" } };

  if (!apiUrl.success) return { ok: false, problem: { kind: "api_url_invalid" } };

  return { ok: true, config: { signIn: "password", apiUrl: apiUrl.data, ownerToken: new Secret(token.data) } };
}
