import { spawn } from "node:child_process";
import { dropArea, openPostgres } from "@browsernet/core";
import pg from "pg";
import { z } from "zod";
import type { Bucket } from "./object-store.ts";
import { withoutSecrets } from "./settings.ts";
import type { Vault } from "./vault.ts";

const FOLDER = "browsernet-backups/";
const NAME = /^browsernet-backups\/(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)Z\.dump$/;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** A little less than a day, so that it does not get later every day. */
const EVERY_MS = DAY_MS - HOUR_MS / 2;
const KEEP_MS = 30 * DAY_MS;
/** Kept however old they are, for when BrowserNet was off or could not save any for a long time. */
const KEEP_AT_LEAST = 7;
/** How old the newest one gets before whoever runs BrowserNet has to look, and how long there may be none after a start. */
const LATE_MS = 30 * HOUR_MS;
const LATE_FIRST_MS = 3 * HOUR_MS;
/** A start is busy enough without one, and a BrowserNet that keeps ending should not make one each time. */
const FIRST_LOOK_MS = 60_000;
const TOOL_MS = 15 * 60_000;
/** Small databases sleep when nobody uses them, and take up to half a minute to wake. */
const CONNECT_S = 40;
/** Everything of BrowserNet's, and nothing of the server's own. Only its superuser could put that back. */
const OWN_AREAS = ["--schema=browsernet_people", "--schema=person_*"];
/** Every object holds a lock until its transaction ends, and a server has room for a few thousand of them. */
const OBJECTS_AT_ONCE = 500;
const OWN_NAMES = "SELECT nspname AS name FROM pg_namespace WHERE nspname = 'browsernet_people' OR nspname LIKE 'person\\_%'";
const MAX_TROUBLE = 300;

export interface Backup {
  name: string;
  at: number;
}

export interface BackupsOptions {
  bucket: Bucket;
  /** Backups hold what everybody bought, so they are encrypted before they leave. */
  vault: Vault;
  databaseUrl: string;
  clock?: () => number;
}

export interface Backups {
  /** Newest first. */
  list(signal?: AbortSignal): Promise<Backup[]>;
  make(signal?: AbortSignal): Promise<Backup>;
  /** Deletes what is older than a month. */
  tidyUp(signal?: AbortSignal): Promise<void>;
  /** Puts a backup into a database that BrowserNet has never used, all of it or nothing. Gives how many people are in it. */
  restore(name: string, into: string): Promise<number>;
}

function readName(name: string): Backup | null {
  const [, day, hours, minutes, seconds] = NAME.exec(name) ?? [];
  const at = day === undefined ? Number.NaN : Date.parse(`${day}T${hours}:${minutes}:${seconds}Z`);
  return Number.isNaN(at) ? null : { name, at };
}

/** The same ways to use TLS as `pg` has, in the words of Postgres's own tools. They look for certificates in a file of their own unless told otherwise. */
const TLS: Record<string, Record<string, string>> = {
  disable: { PGSSLMODE: "disable" },
  "no-verify": { PGSSLMODE: "require" },
  "verify-ca": { PGSSLMODE: "verify-full", PGSSLROOTCERT: "system" },
  "verify-full": { PGSSLMODE: "verify-full", PGSSLROOTCERT: "system" },
};

/** What Postgres's own tools need to know. As arguments, every program on the computer could read it. */
export function connectionOf(databaseUrl: string): Record<string, string> {
  // Read by the same code that BrowserNet connects with. This makes no connection.
  const { host, port, user = "", password, database = "" } = new pg.Client({ connectionString: databaseUrl });
  const mode = URL.parse(databaseUrl)?.searchParams.get("sslmode") ?? null;
  return {
    PGHOST: host,
    PGPORT: String(port),
    PGUSER: user,
    PGPASSWORD: typeof password === "string" ? password : "",
    PGDATABASE: database,
    PGCONNECT_TIMEOUT: String(CONNECT_S),
    ...(mode !== null && (TLS[mode] ?? { PGSSLMODE: mode })),
  };
}

function runTool(command: "pg_dump" | "pg_restore", args: string[], databaseUrl: string, input: Buffer | null, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...withoutSecrets(process.env), ...connectionOf(databaseUrl) },
      stdio: ["pipe", "pipe", "pipe"],
      signal: AbortSignal.any([AbortSignal.timeout(TOOL_MS), ...(signal ? [signal] : [])]),
    });
    const output: Buffer[] = [];
    let trouble = "";
    child.stdout.on("data", (chunk: Buffer) => void output.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => void (trouble = (trouble + chunk.toString("utf8")).slice(0, MAX_TROUBLE)));
    // It can end before it has read everything, and then its own words say why.
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => reject("code" in error && error.code === "ENOENT" ? new Error(`${command} is missing. It comes with Postgres`) : error));
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(output)) : reject(new Error(`${command} failed: ${trouble.trim() || `it ended with ${code}`}`))));
    child.stdin.end(input ?? undefined);
  });
}

export function openBackups({ bucket, vault, databaseUrl, clock = Date.now }: BackupsOptions): Backups {
  async function list(signal?: AbortSignal): Promise<Backup[]> {
    return (await bucket.list(FOLDER, signal)).flatMap((name) => readName(name) ?? []).toSorted((a, b) => b.at - a.at);
  }
  return {
    list,
    async make(signal) {
      const dump = await runTool("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", ...OWN_AREAS], databaseUrl, null, signal);
      const at = Math.floor(clock() / 1000) * 1000;
      const name = `${FOLDER}${new Date(at).toISOString().slice(0, 19).replaceAll(":", "-")}Z.dump`;
      // Bound to its name, so that nobody can pass an old one off as new.
      await bucket.put(name, vault.sealBytes(name, dump), signal);
      return { name, at };
    },
    async tidyUp(signal) {
      const old = (await list(signal)).slice(KEEP_AT_LEAST).filter(({ at }) => clock() - at > KEEP_MS);
      for (const { name } of old) await bucket.remove(name, signal);
    },
    async restore(name, into) {
      const sealed = await bucket.get(name);
      if (sealed === null) throw new Error("There is no such backup");
      let dump: Buffer;
      try {
        dump = vault.openBytes(name, sealed);
      } catch (error) {
        throw new Error("That backup cannot be opened with this secret key, or it is damaged", { cause: error });
      }
      const target = openPostgres({ connectionString: into, connectTimeoutMs: CONNECT_S * 1000 });
      const ownAreas = async (): Promise<string[]> => z.array(z.object({ name: z.string() })).parse(await target.query(OWN_NAMES)).map((area) => area.name);
      try {
        if ((await ownAreas()).length > 0) throw new Error("That database already has a BrowserNet in it. Nothing was changed. Restore into a new one");
        try {
          await runTool("pg_restore", ["--no-owner", "--no-privileges", `--transaction-size=${OBJECTS_AT_ONCE}`, `--dbname=${connectionOf(into)["PGDATABASE"]}`], into, dump);
          // How far the texts were dealt with. Those that came after the backup would otherwise count a second time.
          await target.query("DELETE FROM browsernet_people.kept WHERE name = 'phone-hub'");
          return z.tuple([z.object({ n: z.number() })]).parse(await target.query("SELECT count(*)::int AS n FROM browsernet_people.people"))[0].n;
        } catch (error) {
          for (const area of await ownAreas()) await dropArea(target, area);
          throw error;
        }
      } finally {
        await target.close();
      }
    },
  };
}

export interface BackupKeeper {
  /** Whether it has been too long since the last backup. */
  isLate(): boolean;
  close(): Promise<void>;
}

/** Makes a backup every day while BrowserNet runs. One that fails is tried again an hour later. `report` gets what did not work. */
export function keepBackups(backups: Backups, { clock = Date.now, firstMs = FIRST_LOOK_MS, everyMs = HOUR_MS, say, report }: { clock?: () => number; firstMs?: number; everyMs?: number; say: (line: string) => void; report: (what: string, error: unknown) => void }): BackupKeeper {
  const closing = new AbortController();
  const startedAt = clock();
  let newestAt: number | null = null;
  let working: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout;

  async function look(): Promise<void> {
    const now = clock();
    // One from the future was made while the clock was wrong, and says nothing about today.
    newestAt = (await backups.list(closing.signal)).find(({ at }) => at <= now)?.at ?? null;
    if (newestAt !== null && now - newestAt < EVERY_MS) return;
    ({ at: newestAt } = await backups.make(closing.signal));
    say("A backup was made.");
    await backups.tidyUp(closing.signal).catch((error: unknown) => void (closing.signal.aborted || report("delete old backups", error)));
  }
  function plan(ms: number): void {
    timer = setTimeout(() => {
      working = look()
        .catch((error: unknown) => void (closing.signal.aborted || report("make a backup", error)))
        .finally(() => closing.signal.aborted || plan(everyMs));
    }, ms);
    timer.unref();
  }
  plan(firstMs);
  return {
    isLate: () => (newestAt === null ? clock() - startedAt > LATE_FIRST_MS : clock() - newestAt > LATE_MS),
    async close() {
      closing.abort();
      clearTimeout(timer);
      await working;
    },
  };
}
