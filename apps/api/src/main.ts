import { resolve } from "node:path";
import { z } from "zod";
import { runUntilSignal } from "./run.ts";

const EnvironmentSchema = z.object({
  /** "link-test" pays with test cards from the owner's own Link account. Link has no real money mode here. */
  BROWSERNET_WALLET: z.enum(["sandbox", "link-test"]).default("sandbox"),
  /** Where the Link CLI is, when it is not on the PATH. */
  BROWSERNET_LINK_CLI: z.string().min(1).optional(),
});

const environment = EnvironmentSchema.safeParse(process.env);
if (environment.success) {
  const { BROWSERNET_WALLET: wallet, BROWSERNET_LINK_CLI: linkCli } = environment.data;
  await runUntilSignal({ dataDir: resolve(import.meta.dirname, "../../../.data"), wallet, ...(linkCli !== undefined && { linkCli }) });
} else {
  console.error(`BrowserNet did not start. ${z.prettifyError(environment.error)}`);
  process.exitCode = 1;
}
