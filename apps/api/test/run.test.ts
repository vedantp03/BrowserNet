import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Secret } from "@browsernet/contracts";
import { expect, it, onTestFinished } from "vitest";
import { PHOTON_KEY, PROJECT, startFakePhoton } from "../../../packages/texting/test/fake-photon.ts";
import { freePort } from "../../console/test/ports.ts";
import type { RunOptions } from "../src/run.ts";

const RUN_APP = fileURLToPath(new URL("../../console/test/run-app.ts", import.meta.url));

function run(options: RunOptions) {
  const child: ChildProcess = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), RUN_APP, JSON.stringify(options), JSON.stringify({ photon: PHOTON_KEY })], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  const ended = new Promise<number | null>((resolve) => child.once("exit", resolve));
  onTestFinished(async () => {
    child.kill("SIGKILL");
    await ended;
  });
  return { child, ended, output: () => output };
}

/** Of every file with its last change, so that a write shows even when it wrote the same again. */
async function fingerprint(directory: string): Promise<string> {
  const hash = createHash("sha256");
  for (const entry of (await readdir(directory, { recursive: true, withFileTypes: true })).filter((found) => found.isFile()).toSorted((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)))) {
    const path = join(entry.parentPath, entry.name);
    hash.update(`${path} ${(await stat(path)).mtimeMs} `).update(await readFile(path));
  }
  return hash.digest("hex");
}

it("does not touch the database of a BrowserNet that is running already", { timeout: 60_000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "browsernet-run-"));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const options: RunOptions = { dataDir, consolePort: null, openBrowser: false, mode: { kind: "live", port: await freePort() } };
  const first = run(options);
  await expect.poll(first.output, { timeout: 30_000 }).toContain("Credentials: ");
  const before = await fingerprint(join(dataDir, "live-db"));

  const second = run(options);
  expect(await second.ended).toBe(1);
  expect(second.output()).toContain("Maybe BrowserNet is running already.");
  expect(await fingerprint(join(dataDir, "live-db"))).toBe(before);

  first.child.kill("SIGINT");
  expect(await first.ended).toBe(0);
});

it.each([false, true])("stops soon and cleanly, also when Photon does not hang up (%s)", { timeout: 60_000 }, async (isDeaf) => {
  const dataDir = await mkdtemp(join(tmpdir(), "browsernet-run-"));
  const photon = await startFakePhoton();
  photon.isDeaf = isDeaf;
  onTestFinished(() => photon.close());
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const app = run({ dataDir, consolePort: null, openBrowser: false, mode: { kind: "shared", playMoney: true, port: await freePort(), photon: { projectId: PROJECT, apiKey: new Secret(PHOTON_KEY), baseUrl: photon.url } } });
  await expect.poll(app.output, { timeout: 30_000 }).toContain("Agents connect to: ");
  await expect.poll(() => photon.subscriptions).toHaveLength(1);
  const asked = performance.now();
  app.child.kill("SIGINT");
  expect(await app.ended).toBe(0);
  expect(performance.now() - asked).toBeLessThan(10_000);
  expect(app.output()).not.toContain("took too long");
  expect((await stat(join(dataDir, "shared-key.json"))).mode & 0o777).toBe(0o600);
});
