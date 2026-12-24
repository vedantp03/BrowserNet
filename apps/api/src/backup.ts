import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { Secret } from "@browsernet/contracts";
import { reasonOf } from "@browsernet/core";
import { z } from "zod";
import { type Backup, openBackups } from "./backups.ts";
import { bucketFrom } from "./object-store.ts";
import { DatabaseUrlSchema, readSettings } from "./settings.ts";
import { createVault } from "./vault.ts";

/** Makes a backup, lists them, or puts one into a new database. For a BrowserNet with accounts in Postgres. */

const USAGE = `Usage:
  npm run backup                   makes one now
  npm run backup -- --list         shows which there are
  npm run backup -- --restore NAME puts one into the empty database BROWSERNET_RESTORE_URL. NAME can be "latest"`;
const EnvironmentSchema = z.object({ BROWSERNET_SECRET_KEY: z.string().trim().min(1), BROWSERNET_DATABASE_URL: DatabaseUrlSchema, BROWSERNET_RESTORE_URL: DatabaseUrlSchema.optional() });

const describe = ({ name, at }: Backup): string => `${name}  (${new Date(at).toUTCString()})`;

async function run(): Promise<string> {
  const { values } = parseArgs({ options: { list: { type: "boolean", default: false }, restore: { type: "string" } } });
  const settings = await readSettings(resolve(import.meta.dirname, "../../../.env"), process.env);
  const environment = EnvironmentSchema.safeParse(settings);
  if (!environment.success) throw new Error(z.prettifyError(environment.error));
  const bucket = bucketFrom(settings);
  if (bucket === null) throw new Error("There is no place for backups. Set BUCKET_NAME, AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY");
  const { BROWSERNET_SECRET_KEY: key, BROWSERNET_DATABASE_URL: databaseUrl, BROWSERNET_RESTORE_URL: into } = environment.data;
  const backups = openBackups({ bucket, vault: createVault(new Secret(key)), databaseUrl });

  if (values.list) return (await backups.list()).map(describe).join("\n") || "There are no backups yet.";
  if (values.restore === undefined) return `Made ${describe(await backups.make())}`;
  if (into === undefined) throw new Error("BROWSERNET_RESTORE_URL has to name the new database to restore into");
  const name = values.restore === "latest" ? (await backups.list())[0]?.name : values.restore;
  if (name === undefined) throw new Error("There are no backups yet");
  const people = await backups.restore(name, into);
  return `Restored ${name}, with ${people} ${people === 1 ? "account" : "accounts"} in it.\nTo use it, start BrowserNet with that database as BROWSERNET_DATABASE_URL and the same BROWSERNET_SECRET_KEY.\nWhat happened after the backup is undone: agents, browsers and accounts that were removed since then have access again. Texts from before that start get no answer.`;
}

try {
  console.log(await run());
} catch (error) {
  const isUsage = error instanceof Error && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS");
  console.error(isUsage ? USAGE : reasonOf(error));
  process.exitCode = isUsage ? 2 : 1;
}
