/**
 * Runs the tests that a real Postgres makes a difference to, on one that Docker starts for this and removes
 * again: `npm run check:postgres`. PGlite, which the other tests use, only ever does one thing at a time.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";

const IMAGE = "postgres:17-alpine";
const TESTS = ["packages/core/test/alone.test.ts", "apps/api/test/backups.test.ts", "apps/api/test/shared.test.ts", "apps/api/test/sign-in-by-phone.test.ts", "apps/api/test/people.test.ts"];
const NAME = `browsernet-check-${randomBytes(4).toString("hex")}`;
const PASSWORD = randomBytes(12).toString("hex");
const docker = (args: string[]): string => {
  const { status, stdout, stderr } = spawnSync("docker", args, { encoding: "utf8" });
  if (status !== 0) throw new Error(`docker ${args[0]} failed: ${stderr}`);
  return stdout.trim();
};

/** Postgres's own tools, from the same image, so that nobody has to install them. */
async function writeTools(directory: string): Promise<void> {
  const path = spawnSync("which", ["docker"], { encoding: "utf8" }).stdout.trim();
  for (const tool of ["pg_dump", "pg_restore"]) {
    const file = join(directory, tool);
    await writeFile(file, `#!/bin/sh\nexec "${path}" exec -i -e PGHOST=127.0.0.1 -e PGPORT=5432 -e PGUSER -e PGPASSWORD -e PGDATABASE ${NAME} ${tool} "$@"\n`);
    await chmod(file, 0o755);
  }
}

const tools = await mkdtemp(join(tmpdir(), "browsernet-tools-"));
try {
  docker(["run", "-d", "--rm", "--name", NAME, "-e", `POSTGRES_PASSWORD=${PASSWORD}`, "-e", "POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256", "-p", "127.0.0.1::5432", "--tmpfs", "/var/lib/postgresql/data", IMAGE, "-c", "max_connections=500"]);
  await writeTools(tools);
  const url = `postgres://postgres:${PASSWORD}@${docker(["port", NAME, "5432/tcp"]).split("\n")[0]}/postgres`;
  for (let tries = 0; ; tries += 1) {
    const client = new pg.Client({ connectionString: url });
    const isUp = await client.connect().then(() => true, () => false);
    await client.end().catch(() => undefined);
    if (isUp) break;
    if (tries > 60) throw new Error("Postgres did not start in time");
    await new Promise((done) => setTimeout(done, 500));
  }
  const tests = spawn("npx", ["vitest", "run", ...TESTS], { cwd: resolve(import.meta.dirname, "../../.."), stdio: "inherit", env: { ...process.env, PATH: `${tools}:${process.env["PATH"]}`, BROWSERNET_TEST_POSTGRES: url } });
  process.exitCode = await new Promise<number>((done) => tests.once("exit", (code) => done(code ?? 1)));
} finally {
  spawnSync("docker", ["rm", "-f", NAME]);
  await rm(tools, { recursive: true, force: true });
}
