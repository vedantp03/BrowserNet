import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { readSettings } from "../src/settings.ts";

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
