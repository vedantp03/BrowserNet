import { randomBytes } from "node:crypto";
import pg from "pg";
import { z } from "zod";
import { type Database, openPostgres } from "./database.ts";
import { reasonOf } from "./reason.ts";

/** Different from the first keys in store.ts, which are for single transactions. */
const LOCK_PROGRAM = 4200;
const LOCK = { /** Held by the one BrowserNet that has the database. */ database: 1, /** Shared by its transactions, so that the next one can wait for their end. */ transactions: 2 };
/** Counts who had the database so far. Not part of what BrowserNet keeps, and so not in its backups. */
const TURNS = "browsernet_lock.turns";
const NAME = "browsernet";
const TRY_MS = 1_000;
const CHECK_MS = 10_000;
/** Of one question on the connection that holds the lock. */
const ANSWER_MS = 5_000;
/** Small databases sleep when nobody uses them, and take up to half a minute to wake. */
const CONNECT_MS = 40_000;
/** How long a statement waits while it is not certain whether the lock is still held. */
const PATIENCE_MS = 10_000;
/** For a goodbye to a server that may not be there any more. */
const GOODBYE_MS = 2_000;

const HeldSchema = z.object({ rows: z.tuple([z.object({ held: z.boolean() })]) });
const TurnSchema = z.tuple([z.object({ turn: z.number().int() })]);
const HoldersSchema = z.object({ rows: z.array(z.object({ pid: z.number(), name: z.string().nullable() })) });

/** Wrong password, no such database and the like. Waiting does not help. */
const isRefusal = (error: unknown): boolean => error instanceof pg.DatabaseError && /^(?:28|3D|42)/.test(error.code ?? "");

/** Another program has the database. */
export class TakenError extends Error {}

export interface LonelyDatabase {
  /** Its statements wait while the lock is in doubt, and fail once it is lost. Closing it gives the lock back, after everything else. */
  database: Database;
  /** Settles when another BrowserNet has the database. This one then has to stop. Never settles otherwise. */
  lost: Promise<void>;
}

export interface LonelyOptions {
  connectionString: string;
  /** How long to wait for a BrowserNet that is just stopping, or that was cut off without a goodbye, and for a server that does not answer yet. */
  waitMs?: number;
  signal?: AbortSignal;
  /** Hears in words when it has to wait for the database, at the start or later, and when it is back. */
  say?: (line: string) => void;
  /** How often the connection with the lock is asked whether it still lives. Only tests change it. */
  checkMs?: number;
}

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

/**
 * Opens a Postgres database for this program alone. BrowserNet keeps in memory what it is doing, so two of
 * them on one database would order twice and answer the same text twice. The lock belongs to one connection,
 * so Postgres frees it when this program ends, however it ends. It needs a direct connection to the server:
 * a pooler that shares connections out would hand the lock to somebody else.
 *
 * A program can lose that connection without hearing of it, for example while its computer sleeps. So whoever
 * gets the lock also takes a new turn, and every transaction looks whether the turn is still its own.
 */
export async function openPostgresAlone({ connectionString, waitMs = 90_000, signal = new AbortController().signal, say = () => undefined, checkMs = CHECK_MS }: LonelyOptions): Promise<LonelyDatabase> {
  // Tells a connection of our own, which the server has not missed yet, from another BrowserNet.
  const name = `${NAME} ${randomBytes(8).toString("hex")}`;
  const closing = new AbortController();
  let holder: pg.Client | null = null;
  let turn: number | null = null;
  let isLost = false;
  let tellLost = (): void => undefined;
  const lost = new Promise<void>((resolve) => void (tellLost = resolve));
  const waiting = new Set<() => void>();
  let regaining: Promise<void> | null = null;

  function lose(): void {
    isLost = true;
    for (const go of [...waiting]) go();
    tellLost();
  }

  const hangUp = (client: pg.Client): Promise<unknown> => Promise.race([client.end().catch(() => undefined), pause(GOODBYE_MS, new AbortController().signal)]);

  /** The first time, it begins a turn of its own, after the last transactions of whoever was here before. Later, somebody else may have had one in between. */
  async function isMyTurn(client: pg.Client): Promise<boolean> {
    if (turn !== null) return TurnSchema.parse((await client.query(`SELECT turn FROM ${TURNS}`)).rows)[0].turn === turn;
    await client.query("CREATE SCHEMA IF NOT EXISTS browsernet_lock");
    await client.query(`CREATE TABLE IF NOT EXISTS ${TURNS} (id int PRIMARY KEY CHECK (id = 1), turn int NOT NULL)`);
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1::int, $2::int)", [LOCK_PROGRAM, LOCK.transactions]);
    const { rows } = await client.query(`INSERT INTO ${TURNS} AS t VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET turn = t.turn + 1 RETURNING turn`);
    await client.query("COMMIT");
    turn = TurnSchema.parse(rows)[0].turn;
    return true;
  }

  /** Whether the lock is ours now. Throws when the server does not answer. */
  async function take(): Promise<boolean> {
    const client = new pg.Client({ connectionString, application_name: name, connectionTimeoutMillis: CONNECT_MS, query_timeout: ANSWER_MS, keepAlive: true });
    client.on("error", () => letGo(client));
    client.on("end", () => letGo(client));
    try {
      await client.connect();
      // The server notices within half a minute when this computer is gone, and frees the lock.
      await client.query("SET tcp_keepalives_idle = 15");
      await client.query("SET tcp_keepalives_interval = 5");
      await client.query("SET tcp_keepalives_count = 3");
      const { rows } = HeldSchema.parse(await client.query("SELECT pg_try_advisory_lock($1::int, $2::int) AS held", [LOCK_PROGRAM, LOCK.database]));
      if (rows[0].held) {
        if (!(await isMyTurn(client))) lose();
        if (isLost || closing.signal.aborted) {
          await hangUp(client);
          return false;
        }
        holder = client;
        for (const go of [...waiting]) go();
        return true;
      }
      const holders = HoldersSchema.parse(
        await client.query(
          "SELECT l.pid, a.application_name AS name FROM pg_locks l LEFT JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2 AND l.classid::bigint = $1 AND l.objid::bigint = $2 AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())",
          [LOCK_PROGRAM, LOCK.database],
        ),
      );
      for (const { pid } of holders.rows.filter((other) => other.name === name)) await client.query("SELECT pg_terminate_backend($1::int)", [pid]);
      await hangUp(client);
      return false;
    } catch (error) {
      await hangUp(client);
      throw error;
    }
  }

  function letGo(client: pg.Client): void {
    void hangUp(client);
    if (holder !== client) return;
    holder = null;
    regain();
  }

  /** After the connection was cut. The server may only have restarted, or another BrowserNet may have come. */
  function regain(): void {
    if (closing.signal.aborted || isLost) return;
    regaining ??= (async () => {
      let refusals = 0;
      let hasSaid = false;
      while (!closing.signal.aborted && holder === null && !isLost) {
        const isOurs = await take().catch((error: unknown) => {
          if (!hasSaid) say(`The database is not answering: ${error instanceof Error ? error.message : "unknown reason"}. Trying again.`);
          hasSaid = true;
          return null;
        });
        if (isOurs === true) {
          if (hasSaid) say("The database is answering again.");
          break;
        }
        // Once may have been our own connection, which has only just been ended.
        refusals = isOurs === false ? refusals + 1 : 0;
        if (refusals >= 3) lose();
        await pause(TRY_MS, closing.signal);
      }
    })().finally(() => {
      regaining = null;
      // It may have been cut again at the last moment.
      if (holder === null) regain();
    });
  }

  async function watch(): Promise<void> {
    while (!closing.signal.aborted && !isLost) {
      await pause(checkMs, closing.signal);
      // An answer that does not come ends the connection, and with it the claim to the lock.
      const asked = holder;
      await asked?.query("SELECT 1").catch(() => letGo(asked));
    }
  }

  const taken = (): TakenError => new TakenError("Another BrowserNet uses this database now");

  async function held(): Promise<void> {
    if (holder === null && !isLost) {
      await new Promise<void>((resolve) => {
        const go = (): void => {
          clearTimeout(timer);
          waiting.delete(go);
          resolve();
        };
        const timer = setTimeout(go, PATIENCE_MS);
        waiting.add(go);
      });
    }
    if (isLost) throw taken();
    if (holder === null) throw new Error("The database is not answering");
  }

  const deadline = performance.now() + waitMs;
  for (let isFirst = true; ; isFirst = false) {
    let trouble: unknown = new TakenError("Another BrowserNet uses this database. Stop that one first");
    try {
      if (await take()) break;
    } catch (error) {
      if (isRefusal(error)) throw error;
      trouble = error;
    }
    if (performance.now() >= deadline) throw trouble;
    if (isFirst) say(trouble instanceof TakenError ? "Another BrowserNet uses the database. Waiting for it to stop." : `The database is not answering yet (${reasonOf(trouble)}). Trying again.`);
    await pause(TRY_MS, signal);
    if (signal.aborted) throw new Error("It was stopped");
  }
  const watching = watch();
  const pool = openPostgres({
    connectionString,
    first: {
      // Two statements, because the second one has to see what was there once the first has waited.
      statements: `SELECT pg_advisory_xact_lock_shared(${LOCK_PROGRAM}, ${LOCK.transactions}); SELECT turn FROM ${TURNS}`,
      check(rows) {
        if (TurnSchema.parse(rows)[0].turn === turn) return;
        lose();
        throw taken();
      },
    },
  });

  return {
    lost,
    database: {
      query: async (text, params) => {
        await held();
        return pool.query(text, params);
      },
      transaction: async (work) => {
        await held();
        return pool.transaction(work);
      },
      async close() {
        // Whoever waits for the lock may go ahead only when nothing of ours is under way any more.
        await pool.close().finally(async () => {
          closing.abort();
          const last = holder;
          holder = null;
          if (last !== null) await hangUp(last);
          // Whoever is just trying to get the lock back gives it up again by itself.
          await Promise.race([Promise.all([watching, regaining]), pause(GOODBYE_MS, new AbortController().signal)]);
        });
      },
    },
  };
}
