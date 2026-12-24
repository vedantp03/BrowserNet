import { randomBytes } from "node:crypto";
import pg from "pg";

/** A real server, where one is at hand: `npm run check:postgres` starts one. PGlite has one session, so it cannot show what several do to each other. */
export const POSTGRES_URL = process.env["BROWSERNET_TEST_POSTGRES"];

/** A database of its own, so that tests can run at the same time. */
export async function newDatabase(server: string): Promise<{ url: string; admin: pg.Client; drop: () => Promise<void> }> {
  const admin = new pg.Client({ connectionString: server });
  // Tests end connections on purpose, and stop the whole server too.
  admin.on("error", () => undefined);
  await admin.connect();
  const name = `test_${randomBytes(8).toString("hex")}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(server);
  url.pathname = `/${name}`;
  return {
    url: url.href,
    admin,
    async drop() {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}
