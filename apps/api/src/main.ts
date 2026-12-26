import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { CurrencySchema, minorDigits, OriginSchema, Secret } from "@browsernet/contracts";
import { namedSite } from "@browsernet/shop";
import { z } from "zod";
import { type Bucket, bucketFrom } from "./object-store.ts";
import { type Internet, runUntilSignal } from "./run.ts";
import { DatabaseUrlSchema, readSettings } from "./settings.ts";
import { isVaultKey } from "./vault.ts";

const USAGE = "Usage: npm start [-- --no-console] [-- --no-open], or: npm run play-money, or: npm run practice, or: npm run accounts, with the same options";
const CONSOLE_PORT = 4200;

/** Whole units of the currency, because nobody thinks of a limit in cents. */
const LimitSchema = z.coerce.number().int().min(1).max(1_000_000);

const EnvironmentSchema = z.object({
  /** Practice shop only. "link-test" pays with test cards from the owner's own Link account. */
  BROWSERNET_WALLET: z.enum(["sandbox", "link-test"]).default("sandbox"),
  /** Where the Link CLI is, when it is not on the PATH. */
  BROWSERNET_LINK_CLI: z.string().min(1).optional(),
  BROWSERNET_COUNTRY: z
    .string()
    .regex(/^[A-Z]{2}$/, "must be a country code such as US")
    .default("US"),
  BROWSERNET_CURRENCY: CurrencySchema.default("USD"),
  BROWSERNET_MAX_PURCHASE: LimitSchema.default(2_000),
  BROWSERNET_MAX_DAY: LimitSchema.default(5_000),
  /** Stores that nobody can buy from here, by their site or their name at Shopify, with commas between them. */
  BROWSERNET_BLOCKED_STORES: z
    .string()
    .default("")
    .transform((stores) => stores.split(",").map((store) => store.trim()).filter((store) => store !== ""))
    .refine((stores) => stores.every((store) => namedSite(store) !== null), "must be websites with commas between them, such as shop.example, other.example"),
  /** BrowserNet's own Agent Identity at Shopify. */
  SHOP_CLIENT_ID: z.string().trim().min(1).optional(),
  SHOP_CLIENT_SECRET: z
    .string()
    .trim()
    .min(1)
    .transform((value) => new Secret(value))
    .optional(),
  /** BrowserNet's own project at Photon, which carries the texts to and from everybody's phones. */
  PHOTON_PROJECT_ID: z.string().trim().min(1).optional(),
  PHOTON_API_KEY: z
    .string()
    .trim()
    .min(1)
    .transform((value) => new Secret(value))
    .optional(),
  /** For many people only. Encrypts what is private in the database, and has to stay the same for ever. */
  BROWSERNET_SECRET_KEY: z
    .string()
    .trim()
    .refine(isVaultKey, "must be 32 random bytes in Base64, as this makes them: openssl rand -base64 32")
    .transform((value) => new Secret(value))
    .optional(),
  /** For many people only: a Postgres database. */
  BROWSERNET_DATABASE_URL: DatabaseUrlSchema.optional(),
  /** For many people only: where they find it on the internet. Something in front has to do the HTTPS, and pass everything on to the port. */
  BROWSERNET_PUBLIC_URL: OriginSchema.refine((url) => url.startsWith("https://"), "must begin with https://").optional(),
  /** For many people only: what they pay with. It has no default, because either would be a bad surprise to somebody who meant the other. */
  BROWSERNET_MONEY: z.enum(["play", "real"]).optional(),
  BROWSERNET_PUBLIC_PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
  /** The header in which what is in front says who the visitor is. It must not let visitors set it themselves. */
  BROWSERNET_MAX_DAILY_MB: z.coerce.number().int().min(100).max(1_000_000).optional(),
  BROWSERNET_VISITOR_HEADER: z.string().trim().toLowerCase().regex(/^[a-z0-9-]+$/, "must be the name of a header").optional(),
})
  .refine(({ SHOP_CLIENT_ID: id, SHOP_CLIENT_SECRET: secret }) => (id === undefined) === (secret === undefined), { message: "SHOP_CLIENT_ID and SHOP_CLIENT_SECRET only work together" })
  .refine(({ PHOTON_PROJECT_ID: id, PHOTON_API_KEY: key }) => (id === undefined) === (key === undefined), { message: "PHOTON_PROJECT_ID and PHOTON_API_KEY only work together" })
  // A server's own disk may be gone after the next start, and with the key everything that was encrypted with it.
  .refine(({ BROWSERNET_PUBLIC_URL: url, BROWSERNET_SECRET_KEY: key, BROWSERNET_DATABASE_URL: database }) => url === undefined || (key !== undefined && database !== undefined), { message: "BROWSERNET_PUBLIC_URL also needs BROWSERNET_SECRET_KEY and BROWSERNET_DATABASE_URL" });

function readArguments(): { practice: boolean; playMoney: boolean; accounts: boolean; ownConsole: boolean; openBrowser: boolean } | null {
  try {
    const { values } = parseArgs({ options: { practice: { type: "boolean", default: false }, "play-money": { type: "boolean", default: false }, accounts: { type: "boolean", default: false }, "no-console": { type: "boolean", default: false }, "no-open": { type: "boolean", default: false } } });
    if (values.practice && (values["play-money"] || values.accounts)) return null;
    // Without a terminal, nobody may be in front of the screen.
    return { practice: values.practice, playMoney: values["play-money"], accounts: values.accounts, ownConsole: !values["no-console"], openBrowser: !values["no-open"] && process.stdout.isTTY };
  } catch {
    return null;
  }
}

/** Only looked at for a BrowserNet that has backups. The names are common, and may be set here for something else. */
function readBucket(): { bucket: Bucket | null } | { problem: string } {
  if (args?.accounts !== true || settings["BROWSERNET_DATABASE_URL"] === undefined) return { bucket: null };
  try {
    return { bucket: bucketFrom(settings) };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : "The place for backups is not usable." };
  }
}

const minorUnits = (amount: number, currency: string): number => amount * 10 ** minorDigits(currency);

const args = readArguments();
const settings = await readSettings(resolve(import.meta.dirname, "../../../.env"), process.env);
const environment = EnvironmentSchema.safeParse(settings);
const backups = readBucket();
if (args === null) {
  console.error(USAGE);
  process.exitCode = 2;
} else if (!environment.success) {
  console.error(`BrowserNet did not start. ${z.prettifyError(environment.error)}`);
  process.exitCode = 1;
} else if ("problem" in backups) {
  console.error(`BrowserNet did not start. ${backups.problem}`);
  process.exitCode = 1;
} else if (args.accounts && environment.data.PHOTON_PROJECT_ID === undefined) {
  console.error("BrowserNet did not start. People sign in with their phones, which needs PHOTON_PROJECT_ID and PHOTON_API_KEY in the .env file.");
  process.exitCode = 1;
} else if (environment.data.BROWSERNET_PUBLIC_URL !== undefined && (!args.accounts || !args.ownConsole)) {
  console.error("BrowserNet did not start. Only one with accounts and its console can be on the internet: npm run accounts");
  process.exitCode = 1;
} else if (args.accounts && !args.playMoney && environment.data.BROWSERNET_MONEY === undefined) {
  console.error("BrowserNet did not start. Say what people pay with: BROWSERNET_MONEY has to be play or real.");
  process.exitCode = 1;
} else if (environment.data.BROWSERNET_MONEY !== undefined && (!args.accounts || (args.playMoney && environment.data.BROWSERNET_MONEY === "real"))) {
  console.error(args.accounts ? "BrowserNet did not start. BROWSERNET_MONEY=real and --play-money are not possible together." : "BrowserNet did not start. BROWSERNET_MONEY is only for one with --accounts.");
  process.exitCode = 1;
} else {
  const { BROWSERNET_WALLET: wallet, BROWSERNET_LINK_CLI: linkCli, BROWSERNET_COUNTRY: country, BROWSERNET_CURRENCY: currency, BROWSERNET_MAX_PURCHASE: maxPurchase, BROWSERNET_MAX_DAY: maxDay, BROWSERNET_BLOCKED_STORES: blockedStores, SHOP_CLIENT_ID: clientId, SHOP_CLIENT_SECRET: clientSecret, PHOTON_PROJECT_ID: projectId, PHOTON_API_KEY: apiKey, BROWSERNET_SECRET_KEY: key, BROWSERNET_DATABASE_URL: databaseUrl, BROWSERNET_PUBLIC_URL: publicUrl, BROWSERNET_PUBLIC_PORT: publicPort, BROWSERNET_VISITOR_HEADER: visitorHeader = null, BROWSERNET_MAX_DAILY_MB: maxDailyMb } = environment.data;
  const internet: Internet | undefined = publicUrl === undefined ? undefined : { url: publicUrl, port: publicPort, visitorHeader, maxDailyBytes: maxDailyMb === undefined ? null : maxDailyMb * 1_000_000 };
  const photon = projectId !== undefined && apiKey !== undefined && { photon: { projectId, apiKey } };
  const stores = { playMoney: args.playMoney || environment.data.BROWSERNET_MONEY === "play", country, currency, perPurchaseCap: minorUnits(maxPurchase, currency), dailyCap: minorUnits(maxDay, currency), blockedStores, ...(clientId !== undefined && clientSecret !== undefined && { shopRegistration: { clientId, clientSecret } }) };
  await runUntilSignal({
    dataDir: resolve(import.meta.dirname, "../../../.data"),
    consolePort: args.ownConsole ? CONSOLE_PORT : null,
    openBrowser: args.openBrowser,
    mode: args.practice
      ? { kind: "practice", wallet, ...photon, ...(linkCli !== undefined && { linkCli }) }
      : args.accounts && photon !== false
        ? { kind: "shared", ...stores, ...photon, ...(key && { key }), ...(databaseUrl !== undefined && { databaseUrl }), ...(backups.bucket && { bucket: backups.bucket }), ...(internet && { internet }) }
        : { kind: "live", ...stores, ...photon },
  });
}
