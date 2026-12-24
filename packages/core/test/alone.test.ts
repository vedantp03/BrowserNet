import { connect, createServer } from "node:net";
import { PassThrough } from "node:stream";
import pg from "pg";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { openPostgresAlone } from "../src/index.ts";
import { newDatabase, POSTGRES_URL } from "./real-postgres.ts";

const until = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 20_000, interval: 20 });

describe.skipIf(POSTGRES_URL === undefined)("a database for one BrowserNet alone", () => {
  async function server() {
    const database = await newDatabase(POSTGRES_URL ?? "");
    onTestFinished(() => database.drop());
    const open = async (options: Partial<Parameters<typeof openPostgresAlone>[0]> = {}) => {
      const opened = await openPostgresAlone({ connectionString: database.url, checkMs: 100, ...options });
      const state = { isLost: false };
      void opened.lost.then(() => (state.isLost = true));
      onTestFinished(() => opened.database.close().catch(() => undefined));
      return { ...opened, state };
    };
    const lockHolders = async (): Promise<number[]> =>
      (await database.admin.query<{ pid: number }>("SELECT l.pid FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE l.locktype = 'advisory' AND l.classid = 4200 AND l.objid = 1 AND l.granted AND d.datname = $1", [new URL(database.url).pathname.slice(1)])).rows.map(({ pid }) => pid);
    const cutOff = async (pid: number | undefined) => database.admin.query("SELECT pg_terminate_backend($1::int)", [pid]);
    return { ...database, open, lockHolders, cutOff };
  }

  it("does not open for a second one, and says so", async () => {
    const { open } = await server();
    await open();
    const say = vi.fn();
    await expect(open({ waitMs: 1_500, say })).rejects.toThrow("Another BrowserNet uses this database");
    expect(say.mock.calls).toEqual([["Another BrowserNet uses the database. Waiting for it to stop."]]);
  });

  it("waits for a server that is not awake yet, but not when the password is wrong", async () => {
    const { url } = await server();
    const { hostname, port } = new URL(url);
    const free = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const address = probe.address();
        probe.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
      });
    });
    const asleep = new URL(url);
    asleep.port = String(free);
    const say = vi.fn(() => {
      const door = createServer((socket) => {
        const inside = connect(Number(port), hostname);
        socket.pipe(inside).pipe(socket);
        for (const side of [socket, inside]) side.on("error", () => undefined);
      }).listen(free, "127.0.0.1");
      onTestFinished(() => void door.close());
    });
    const opened = await openPostgresAlone({ connectionString: asleep.href, say });
    onTestFinished(() => opened.database.close());
    expect(say.mock.calls).toEqual([[expect.stringMatching(/^The database is not answering yet \(connect ECONNREFUSED .+\)\. Trying again\.$/)]]);

    const wrong = new URL(url);
    wrong.password = "wrong";
    const asked = performance.now();
    await expect(openPostgresAlone({ connectionString: wrong.href })).rejects.toThrow("password authentication failed");
    expect(performance.now() - asked).toBeLessThan(1_000);
  });

  it("sees that somebody took over, also when the database is stricter by default", async () => {
    const { url, open } = await server();
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`ALTER DATABASE "${new URL(url).pathname.slice(1)}" SET default_transaction_isolation = 'serializable'`);
    await admin.end();
    const { database } = await open();
    const [row] = await database.query("SHOW transaction_isolation");
    expect(row).toEqual({ transaction_isolation: "read committed" });
    await database.close();
  });

  it("opens for the next one as soon as the first has closed, with everything that it wrote", async () => {
    const { open } = await server();
    const first = await open();
    await first.database.query("CREATE TABLE notes (body text)");
    const second = open({ waitMs: 20_000 });
    await first.database.query("INSERT INTO notes VALUES ('last words')");
    await first.database.close();
    expect(await (await second).database.query("SELECT body FROM notes")).toEqual([{ body: "last words" }]);
  });

  it("stops waiting when it is told to", async () => {
    const { open } = await server();
    await open();
    const stop = new AbortController();
    const waiting = open({ signal: stop.signal, say: () => stop.abort() });
    await expect(waiting).rejects.toThrow("It was stopped");
  });

  it("lets databases next to each other be used at the same time", async () => {
    const [one, other] = [await server(), await server()];
    await one.open();
    await expect(other.open({ waitMs: 0 })).resolves.toBeDefined();
  });

  it("takes the lock back when its connection is cut, and loses no statement", async () => {
    const { open, lockHolders, cutOff } = await server();
    const { database, state } = await open();
    await database.query("CREATE TABLE notes (n int)");
    for (let round = 0; round < 3; round += 1) {
      const [before] = await lockHolders();
      await cutOff(before);
      await Promise.all(Array.from({ length: 5 }, () => database.transaction((sql) => sql.query("INSERT INTO notes VALUES ($1)", [round]))));
      await until(async () => expect((await lockHolders()).filter((pid) => pid !== before)).toHaveLength(1));
    }
    expect(await database.query("SELECT count(*)::int AS n FROM notes")).toEqual([{ n: 15 }]);
    expect(state.isLost).toBe(false);
  });

  it("writes nothing more once another one has the lock, also when nobody has told it", async () => {
    const { open, url } = await server();
    const { hostname, port } = new URL(url);
    // The first connection through here is the one with the lock. After a word from us it goes on without the server.
    let isFirst = true;
    let forsake = (): void => undefined;
    const door = createServer((socket) => {
      const inside = connect(Number(port), hostname);
      const [out, back] = [new PassThrough(), new PassThrough()];
      socket.pipe(out).pipe(inside);
      inside.pipe(back).pipe(socket);
      for (const side of [socket, inside]) side.on("error", () => undefined);
      if (isFirst) {
        forsake = () => {
          out.unpipe(inside);
          back.unpipe(socket);
          inside.destroy();
        };
      }
      isFirst = false;
    });
    await new Promise<void>((resolve) => door.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void door.close());
    const through = new URL(url);
    through.port = String(z.object({ port: z.number() }).parse(door.address()).port);
    // It does not ask by itself whether it still has the lock.
    const first = await open({ connectionString: through.href, checkMs: 60_000 });
    await first.database.query("CREATE TABLE notes (n int)");

    // One statement is still under way when the next BrowserNet comes. That one waits for it.
    let finish = (): void => undefined;
    const finished = new Promise<void>((resolve) => void (finish = resolve));
    let isUnderWay = (): void => undefined;
    const underWay = new Promise<void>((resolve) => void (isUnderWay = resolve));
    const last = first.database.transaction(async (sql) => {
      await sql.query("INSERT INTO notes VALUES (1)");
      isUnderWay();
      await finished;
    });
    await underWay;
    forsake();
    let isOpen = false;
    const second = open({ waitMs: 20_000 }).then((opened) => ((isOpen = true), opened));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(isOpen).toBe(false);
    finish();
    await last;
    const { database } = await second;
    expect(await database.query("SELECT n FROM notes")).toEqual([{ n: 1 }]);

    expect(first.state.isLost).toBe(false);
    await expect(first.database.query("INSERT INTO notes VALUES (2)")).rejects.toThrow("Another BrowserNet uses this database now");
    await first.lost;
    await expect(first.database.transaction((sql) => sql.query("INSERT INTO notes VALUES (3)"))).rejects.toThrow("Another BrowserNet uses this database now");
    expect(await database.query("SELECT n FROM notes")).toEqual([{ n: 1 }]);
  });

  it("gives up when somebody else keeps the lock, also before that one has begun its turn", async () => {
    const { open, lockHolders, cutOff, url } = await server();
    const first = await open();
    const other = new pg.Client({ connectionString: url });
    onTestFinished(() => other.end());
    await other.connect();
    const taken = other.query("SELECT pg_advisory_lock(4200, 1)");
    const [mine] = await lockHolders();
    await cutOff(mine);
    await taken;
    await first.lost;
    await expect(first.database.query("SELECT 1")).rejects.toThrow("Another BrowserNet uses this database now");
  });

  it("does not come back after somebody else was there, even when they have gone again", async () => {
    const { open, lockHolders, cutOff, admin, url } = await server();
    const first = await open();
    await first.database.query("CREATE TABLE notes (n int)");
    const name = new URL(url).pathname.slice(1);
    await admin.query(`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS false`);
    const [mine] = await lockHolders();
    await cutOff(mine);
    await until(async () => expect(await lockHolders()).toEqual([]));
    // As a second one would leave it.
    const other = new pg.Client({ connectionString: url });
    await admin.query(`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS true`);
    onTestFinished(() => other.end());
    await other.connect();
    await other.query("UPDATE browsernet_lock.turns SET turn = turn + 1");
    await expect(first.database.query("INSERT INTO notes VALUES (1)")).rejects.toThrow("Another BrowserNet uses this database now");
    await first.lost;
  });

  it("says why it cannot go on, once, and when it can again", async () => {
    const { open, lockHolders, cutOff, admin, url } = await server();
    const say = vi.fn();
    const { database, state } = await open({ say });
    const name = new URL(url).pathname.slice(1);
    await admin.query(`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS false`);
    const [mine] = await lockHolders();
    await cutOff(mine);
    await until(() => expect(say).toHaveBeenCalledTimes(1));
    expect(say.mock.calls[0]?.[0]).toMatch(/^The database is not answering: .*not currently accepting connections\. Trying again\.$/);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    await admin.query(`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS true`);
    expect(await database.query("SELECT 1 AS n")).toEqual([{ n: 1 }]);
    expect(say.mock.calls.slice(1)).toEqual([["The database is answering again."]]);
    expect(state.isLost).toBe(false);
  });

  it("writes nothing more once another one has the lock, and says so", async () => {
    const { open, lockHolders, cutOff, url } = await server();
    const first = await open();
    await first.database.query("CREATE TABLE notes (n int)");
    const other = new pg.Client({ connectionString: url });
    onTestFinished(() => other.end());
    await other.connect();
    // Stands in line, so that it is the next one to get the lock whatever happens.
    const taken = other.query("SELECT pg_advisory_lock(4200, 1)");
    const [mine] = await lockHolders();
    await cutOff(mine);
    await taken;
    // As a second one does next. Until then a statement may still go through, and the second one waits for its end.
    await other.query("UPDATE browsernet_lock.turns SET turn = turn + 1");
    await expect(first.database.query("INSERT INTO notes VALUES (1)")).rejects.toThrow("Another BrowserNet uses this database now");
    await first.lost;
    await expect(first.database.transaction((sql) => sql.query("INSERT INTO notes VALUES (2)"))).rejects.toThrow("Another BrowserNet uses this database now");
    expect((await other.query("SELECT * FROM notes")).rows).toEqual([]);
    await first.database.close();
    expect(await lockHolders()).toHaveLength(1);
  });
});
