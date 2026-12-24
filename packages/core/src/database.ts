import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { z } from "zod";

export type Param = string | number | boolean | null;

export interface Sql {
  query(text: string, params?: Param[]): Promise<unknown[]>;
}

export interface Database extends Sql {
  /** Commits before it resolves. When it rejects, the caller must assume nothing about the commit. */
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** In memory without `dataDir`. PGlite runs without fsync: commits survive a process crash, not a power cut. */
export async function openPglite({ dataDir }: { dataDir?: string | undefined } = {}): Promise<Database> {
  if (dataDir !== undefined && !dataDir.includes("://")) await mkdir(dirname(dataDir), { recursive: true, mode: 0o700 });
  return pgliteDatabase(await PGlite.create(dataDir === undefined ? {} : { dataDir }));
}

export function pgliteDatabase(db: PGlite): Database {
  return {
    query: async (text, params = []) => (await db.query<unknown>(text, params)).rows,
    transaction: (work) => db.transaction((tx) => work({ query: async (text, params = []) => (await tx.query<unknown>(text, params)).rows })),
    close: () => db.close(),
  };
}

export interface PostgresOptions {
  connectionString: string;
  /** For a server that has gone without a word. One that is only slow ends the statement itself before that. */
  answerTimeoutMs?: number;
  connectTimeoutMs?: number;
  /**
   * What every transaction begins with. `check` gets the rows of the last of these statements, and ends the
   * transaction when it throws. A statement on its own then gets a transaction too.
   */
  first?: { statements: string; check: (rows: unknown) => void };
}

/** Said each time, because a database can have a stricter one as its default. The turn in `alone.ts` is only seen in time with this one. */
const BEGIN = "BEGIN ISOLATION LEVEL READ COMMITTED";

/** Postgres answers several statements in one message with as many results, which the types of `pg` do not know. */
const rowsOfLast = (results: unknown): unknown => (Array.isArray(results) ? z.object({ rows: z.unknown() }).parse(results.at(-1)).rows : undefined);

export function openPostgres({ connectionString, answerTimeoutMs = 20_000, connectTimeoutMs = 10_000, first }: PostgresOptions): Database {
  const pool = new pg.Pool({
    connectionString,
    connectionTimeoutMillis: connectTimeoutMs,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 15_000,
    query_timeout: answerTimeoutMs,
    keepAlive: true,
  });
  // An idle connection that drops emits "error" on the pool, and an unhandled one would end the process.
  pool.on("error", (error) => console.error(`[browsernet/core] idle Postgres connection failed: ${error.name}`));
  const database: Database = {
    query: async (text, params = []) => (first === undefined ? (await pool.query<Record<string, unknown>>(text, params)).rows : database.transaction((sql) => sql.query(text, params))),
    transaction: async (work) => {
      const client = await pool.connect();
      let broken: Error | undefined;
      // The pool only listens to the connections that nobody uses, and an unhandled "error" would end the process.
      const onError = (error: Error): void => void (broken = error);
      client.on("error", onError);
      const query = async (text: string, params: Param[] = []) => {
        try {
          return await client.query<Record<string, unknown>>(text, params);
        } catch (error) {
          // Not the server's own answer, so nobody knows what the connection is doing.
          if (!(error instanceof pg.DatabaseError)) broken = error instanceof Error ? error : new Error("query failed");
          throw error;
        }
      };
      try {
        if (first === undefined) await query(BEGIN);
        else first.check(rowsOfLast(await query(`${BEGIN}; ${first.statements}`)));
        const result = await work({ query: async (text, params) => (await query(text, params)).rows });
        const commit = await query("COMMIT");
        // Postgres answers COMMIT of an aborted transaction with ROLLBACK instead of an error.
        if (commit.command !== "COMMIT") throw new Error("Postgres rolled the transaction back");
        return result;
      } catch (error) {
        // Closing the connection also ends the transaction.
        if (broken === undefined) await query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        if (broken === undefined) client.off("error", onError);
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
  return database;
}

/** Goes into statements as it is, because a name cannot be a parameter. */
const AREA_NAME = /^[a-z][a-z0-9_]{2,59}$/;

function checked(area: string): string {
  if (!AREA_NAME.test(area) || area.startsWith("pg_") || area === "public" || area === "information_schema") throw new Error("That is no name for an area of the database");
  return area;
}

/** Makes the area, or leaves the one that is there. */
export async function createArea(sql: Sql, area: string): Promise<void> {
  await sql.query(`CREATE SCHEMA IF NOT EXISTS ${checked(area)}`);
}

/** Deletes everything in it, the audit log too. */
export async function dropArea(sql: Sql, area: string): Promise<void> {
  await sql.query(`DROP SCHEMA IF EXISTS ${checked(area)} CASCADE`);
}

/** From here on, the statements of this transaction only find the tables of the area. No connection of the pool keeps it. */
export async function enterArea(transaction: Sql, area: string): Promise<void> {
  await transaction.query("SELECT set_config('search_path', $1, true)", [checked(area)]);
}

/**
 * The same database, where a statement only finds the tables of one area. What belongs to different people is
 * kept apart this way: a query that forgets whose rows it wants cannot find somebody else's, because it has no
 * name for their tables. Closing it leaves the database open.
 */
export function inArea(database: Database, area: string): Database {
  checked(area);
  const within = <T>(work: (sql: Sql) => Promise<T>): Promise<T> =>
    database.transaction(async (sql) => {
      await enterArea(sql, area);
      return work(sql);
    });
  return { query: (text, params) => within((sql) => sql.query(text, params)), transaction: within, close: async () => undefined };
}
