import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { DatabaseUrlSchema, readSettings, withoutSecrets } from "../src/settings.ts";

it("reads the file, lets the environment win, and does not pass the file's values on to other programs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "browsernet-settings-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, ".env");
  expect(await readSettings(path, { A: "1" })).toEqual({ A: "1" });
  await writeFile(path, 'A=from-file\nSHOP_CLIENT_SECRET_FOR_THIS_TEST="a b"\n');
  expect(await readSettings(path, { A: "1" })).toEqual({ A: "1", SHOP_CLIENT_SECRET_FOR_THIS_TEST: "a b" });
  expect(process.env["SHOP_CLIENT_SECRET_FOR_THIS_TEST"]).toBeUndefined();
  await expect(readSettings(directory, {})).rejects.toThrow();
});

it("keeps every secret from the programs that BrowserNet starts", () => {
  const secrets = ["BROWSERNET_OWNER_TOKEN", "BROWSERNET_SECRET_KEY", "BROWSERNET_DATABASE_URL", "BROWSERNET_RESTORE_URL", "SHOP_CLIENT_SECRET", "PHOTON_API_KEY", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"];
  expect(withoutSecrets({ PATH: "/bin", ...Object.fromEntries(secrets.map((name) => [name, "secret"])) })).toEqual({ PATH: "/bin" });
});

it.each([
  ["postgres://ann:p%23w@db.example/net", null],
  ["mysql://db.example/net", "must begin with postgres://"],
  ["postgres://ann:p#w@db.example/net", "special characters in the password"],
  ["postgres://", "special characters in the password"],
  ["postgres://ann:pw@pgbouncer.abc.flympg.net/net", "direct address"],
  ["postgres://ann:pw@ep-cool-1-pooler.eu.neon.tech/net", "direct address"],
])("takes only an address that works for the lock: %s", (url, problem) => {
  const { success, error } = DatabaseUrlSchema.safeParse(url);
  expect(success ? null : error?.issues[0]?.message).toEqual(problem === null ? null : expect.stringContaining(problem));
});
