import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { CurrencySchema, minorDigits, Secret } from "@browsernet/contracts";
import { z } from "zod";
import { runUntilSignal } from "./run.ts";
import { readSettings } from "./settings.ts";

const USAGE = "Usage: npm start [-- --no-console] [-- --no-open], or: npm run practice with the same options";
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
}).refine(({ SHOP_CLIENT_ID: id, SHOP_CLIENT_SECRET: secret }) => (id === undefined) === (secret === undefined), { message: "SHOP_CLIENT_ID and SHOP_CLIENT_SECRET only work together" });

function readArguments(): { practice: boolean; ownConsole: boolean; openBrowser: boolean } | null {
  try {
    const { values } = parseArgs({ options: { practice: { type: "boolean", default: false }, "no-console": { type: "boolean", default: false }, "no-open": { type: "boolean", default: false } } });
    // Without a terminal, nobody may be in front of the screen.
    return { practice: values.practice, ownConsole: !values["no-console"], openBrowser: !values["no-open"] && process.stdout.isTTY };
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
} else {
  const { BROWSERNET_WALLET: wallet, BROWSERNET_LINK_CLI: linkCli, BROWSERNET_COUNTRY: country, BROWSERNET_CURRENCY: currency, BROWSERNET_MAX_PURCHASE: maxPurchase, BROWSERNET_MAX_DAY: maxDay, SHOP_CLIENT_ID: clientId, SHOP_CLIENT_SECRET: clientSecret } = environment.data;
  await runUntilSignal({
    dataDir: resolve(import.meta.dirname, "../../../.data"),
    consolePort: args.ownConsole ? CONSOLE_PORT : null,
    openBrowser: args.openBrowser,
    mode: args.practice
      ? { kind: "practice", wallet, ...(linkCli !== undefined && { linkCli }) }
      : { kind: "live", country, currency, perPurchaseCap: minorUnits(maxPurchase, currency), dailyCap: minorUnits(maxDay, currency), ...(clientId !== undefined && clientSecret !== undefined && { shopRegistration: { clientId, clientSecret } }) },
  });
}
