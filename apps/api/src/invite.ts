import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { NewInvitationSchema, OriginSchema, Secret } from "@browsernet/contracts";
import { z } from "zod";
import { SHARED_KEY_FILE } from "./run.ts";
import { DEFAULT_API_PORT, DEFAULT_CONSOLE_URL } from "./serve.ts";
import { readSettings } from "./settings.ts";
import { operatorTokenOf } from "./shared.ts";

/** Makes an invitation for one new person. BrowserNet has to be running on this computer. */

const ROOT = resolve(import.meta.dirname, "../../..");
const EnvironmentSchema = z.object({
  BROWSERNET_SECRET_KEY: z.string().trim().min(1).optional(),
  BROWSERNET_API_URL: OriginSchema.default(`http://127.0.0.1:${DEFAULT_API_PORT}`),
  BROWSERNET_PUBLIC_URL: OriginSchema.optional(),
  BROWSERNET_CONSOLE_URL: OriginSchema.default(DEFAULT_CONSOLE_URL),
});

async function savedKey(): Promise<string | undefined> {
  try {
    return z.object({ secretKey: z.string() }).parse(JSON.parse(await readFile(resolve(ROOT, ".data", SHARED_KEY_FILE), "utf8"))).secretKey;
  } catch {
    return undefined;
  }
}

async function invite(): Promise<string> {
  const settings = EnvironmentSchema.safeParse(await readSettings(resolve(ROOT, ".env"), process.env));
  if (!settings.success) throw new Error(z.prettifyError(settings.error));
  const { BROWSERNET_SECRET_KEY: key = await savedKey(), BROWSERNET_API_URL: apiUrl, BROWSERNET_CONSOLE_URL: consoleUrl, BROWSERNET_PUBLIC_URL: publicUrl = consoleUrl } = settings.data;
  const notRunning = "BrowserNet is not running here for many people. Start it in another window: npm run accounts";
  if (key === undefined) throw new Error(notRunning);
  const response = await fetch(`${apiUrl}/v1/invitations`, { method: "POST", headers: { authorization: `Bearer ${operatorTokenOf(new Secret(key))}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  if (response?.status !== 201) throw new Error(notRunning);
  const { code, expiresAt } = NewInvitationSchema.parse(await response.json());
  return `Send this to one person. It works once, until ${new Date(expiresAt).toLocaleDateString("en-US", { dateStyle: "long" })}:\n${publicUrl}/sign-in?invitation=${code}`;
}

try {
  console.log(await invite());
} catch (error) {
  console.error(error instanceof Error ? error.message : "Something went wrong.");
  process.exitCode = 1;
}
