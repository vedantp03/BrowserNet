import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { CurrencySchema, minorDigits, Secret } from "@browsernet/contracts";
import { z } from "zod";
import { runUntilSignal } from "./run.ts";
import { readSettings } from "./settings.ts";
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
  BROWSERNET_DATABASE_URL: z.string().trim().regex(/^postgres(?:ql)?:\/\//, "must begin with postgres://").optional(),
})
  .refine(({ SHOP_CLIENT_ID: id, SHOP_CLIENT_SECRET: secret }) => (id === undefined) === (secret === undefined), { message: "SHOP_CLIENT_ID and SHOP_CLIENT_SECRET only work together" })
  .refine(({ PHOTON_PROJECT_ID: id, PHOTON_API_KEY: key }) => (id === undefined) === (key === undefined), { message: "PHOTON_PROJECT_ID and PHOTON_API_KEY only work together" });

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

const minorUnits = (amount: number, currency: string): number => amount * 10 ** minorDigits(currency);

const args = readArguments();
const environment = EnvironmentSchema.safeParse(await readSettings(resolve(import.meta.dirname, "../../../.env"), process.env));
if (args === null) {
  console.error(USAGE);
  process.exitCode = 2;
} else if (!environment.success) {
  console.error(`BrowserNet did not start. ${z.prettifyError(environment.error)}`);
  process.exitCode = 1;
} else if (args.accounts && environment.data.PHOTON_PROJECT_ID === undefined) {
  console.error("BrowserNet did not start. People sign in with their phones, which needs PHOTON_PROJECT_ID and PHOTON_API_KEY in the .env file.");
  process.exitCode = 1;
} else {
  const { BROWSERNET_WALLET: wallet, BROWSERNET_LINK_CLI: linkCli, BROWSERNET_COUNTRY: country, BROWSERNET_CURRENCY: currency, BROWSERNET_MAX_PURCHASE: maxPurchase, BROWSERNET_MAX_DAY: maxDay, SHOP_CLIENT_ID: clientId, SHOP_CLIENT_SECRET: clientSecret, PHOTON_PROJECT_ID: projectId, PHOTON_API_KEY: apiKey, BROWSERNET_SECRET_KEY: key, BROWSERNET_DATABASE_URL: databaseUrl } = environment.data;
  const photon = projectId !== undefined && apiKey !== undefined && { photon: { projectId, apiKey } };
  const stores = { playMoney: args.playMoney, country, currency, perPurchaseCap: minorUnits(maxPurchase, currency), dailyCap: minorUnits(maxDay, currency), ...(clientId !== undefined && clientSecret !== undefined && { shopRegistration: { clientId, clientSecret } }) };
  await runUntilSignal({
    dataDir: resolve(import.meta.dirname, "../../../.data"),
    consolePort: args.ownConsole ? CONSOLE_PORT : null,
    openBrowser: args.openBrowser,
    mode: args.practice
      ? { kind: "practice", wallet, ...photon, ...(linkCli !== undefined && { linkCli }) }
      : args.accounts && photon !== false
        ? { kind: "shared", ...stores, ...photon, ...(key && { key }), ...(databaseUrl !== undefined && { databaseUrl }) }
        : { kind: "live", ...stores, ...photon },
  });
}
