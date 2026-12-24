import { randomBytes, randomUUID } from "node:crypto";
import { PurchaseSchema, Secret } from "@browsernet/contracts";
import { openPostgres } from "@browsernet/core";
import pg from "pg";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { VARIANT, STORE } from "../../../packages/shop/test/fake-shop.ts";
import { newDatabase, POSTGRES_URL } from "../../../packages/core/test/real-postgres.ts";
import { type Backup, type Backups, connectionOf, keepBackups, openBackups } from "../src/backups.ts";
import type { Bucket } from "../src/object-store.ts";
import { createVault, newVaultKey } from "../src/vault.ts";
import { ANN, BEN, openWorld, until } from "./shared-world.ts";

const DAY_MS = 24 * 60 * 60_000;

function memoryBucket() {
  const files = new Map<string, Buffer>();
  const bucket: Bucket = {
    put: async (name, body) => void files.set(name, body),
    get: async (name) => files.get(name) ?? null,
    list: async (prefix) => [...files.keys()].filter((name) => name.startsWith(prefix)).toSorted(),
    remove: async (name) => void files.delete(name),
  };
  return { files, bucket };
}

describe.skipIf(POSTGRES_URL === undefined)("a backup", () => {
  /** As at Fly.io: BrowserNet's user is no superuser, and the server has extensions of its own. */
  const fresh = async () => {
    const { url, drop } = await newDatabase(POSTGRES_URL ?? "");
    const user = `user_${randomBytes(8).toString("hex")}`;
    const [server, inside] = [POSTGRES_URL ?? "", url].map((connectionString) => new pg.Client({ connectionString }));
    if (server === undefined || inside === undefined) throw new Error("no clients");
    await Promise.all([server.connect(), inside.connect()]);
    // The word needs care in an address, in more than one way.
    await server.query(`CREATE ROLE ${user} LOGIN PASSWORD 'p%25#/@ w'`);
    await server.query(`ALTER DATABASE ${new URL(url).pathname.slice(1)} OWNER TO ${user}`);
    await inside.query("CREATE EXTENSION pg_stat_statements");
    await inside.end();
    onTestFinished(async () => {
      await drop();
      await server.query(`DROP ROLE ${user}`);
      await server.end();
    });
    const own = new URL(url);
    own.username = user;
    own.password = encodeURIComponent("p%25#/@ w");
    return { url: own.href };
  };

  it("brings everybody back in a new database, with their phones, agents and purchases", async () => {
    const [before, after] = [await fresh(), await fresh()];
    const [old, restored] = [openPostgres({ connectionString: before.url }), openPostgres({ connectionString: after.url })];
    // Before the world is opened, because what is registered last is closed first.
    onTestFinished(() => restored.close());
    const world = await openWorld({ database: old });
    const [ann, ben] = [await world.signUp(ANN), await world.signUp(BEN)];
    await world.connectShop(ann);
    const { key } = (await world.call(ann, "POST", "/v1/agents", { name: "Claude" })).body as { key: string };
    const { id } = PurchaseSchema.parse((await world.call(key, "POST", "/v1/purchases", { merchantId: STORE, sku: VARIANT, quantity: 1, maxTotal: 5_000, reason: "Cold feet" })).body);
    await until(async () => expect((await world.call(key, "GET", `/v1/purchases/${id}`)).body).toMatchObject({ state: "awaiting_approval" }));
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toContain("YES"));

    const { files, bucket } = memoryBucket();
    const vault = createVault(world.key);
    const { name } = await openBackups({ bucket, vault, databaseUrl: before.url }).make();
    // Made while BrowserNet runs, and unreadable for whoever has the bucket.
    const [stored] = files.values();
    for (const text of ["PGDMP", "Merino", "CREATE", "person_"]) expect(stored?.includes(text), text).toBe(false);

    // What comes later is not in it.
    await world.call(ben, "POST", "/v1/agents", { name: "Too late" });
    const { body: audit } = await world.call(ann, "GET", `/v1/purchases/${id}/audit`);
    world.photon.receive("YES", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toMatch(/^Done with play money/));

    await expect(openBackups({ bucket, vault: createVault(new Secret(newVaultKey())), databaseUrl: before.url }).restore(name, after.url)).rejects.toThrow("cannot be opened with this secret key");
    expect(await openBackups({ bucket, vault, databaseUrl: before.url }).restore(name, after.url)).toBe(2);
    await expect(openBackups({ bucket, vault, databaseUrl: before.url }).restore(name, after.url)).rejects.toThrow("already has a BrowserNet in it. Nothing was changed");
    await expect(openBackups({ bucket, vault, databaseUrl: before.url }).restore(`browsernet-backups/${randomUUID()}`, after.url)).rejects.toThrow("There is no such backup");
    // One that breaks off in the middle leaves nothing behind.
    const cut = "browsernet-backups/cut";
    files.set(cut, vault.sealBytes(cut, vault.openBytes(name, stored ?? Buffer.alloc(0)).subarray(0, -2_000)));
    const empty = await fresh();
    await expect(openBackups({ bucket, vault, databaseUrl: before.url }).restore(cut, empty.url)).rejects.toThrow(/^pg_restore failed/);
    expect(await openBackups({ bucket, vault, databaseUrl: before.url }).restore(name, empty.url)).toBe(2);

    await world.restart({ database: { ...restored, close: async () => undefined } });
    expect((await world.call(key, "GET", `/v1/purchases/${id}`)).body).toMatchObject({ state: "awaiting_approval" });
    expect((await world.call(ann, "GET", `/v1/purchases/${id}/audit`)).body).toEqual(audit);
    expect((await world.call(ann, "GET", "/v1/store-account")).body).toMatchObject({ state: "connected" });
    expect((await world.call(ben, "GET", "/v1/agents")).body).toEqual([]);
    await world.getsAnswer(BEN);
    // Ann's YES came after the backup. It must not buy again by itself, but she can say it again.
    expect((await world.call(key, "GET", `/v1/purchases/${id}`)).body).toMatchObject({ state: "awaiting_approval" });
    world.photon.receive("YES", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN).filter((text) => text.startsWith("Done with play money"))).toHaveLength(2));
    await world.signIn(BEN);
  });

  it("says why it could not be made, without the password", async () => {
    const { url } = await fresh();
    const wrong = new URL(url);
    wrong.password = "not-the-password";
    const { files, bucket } = memoryBucket();
    const failed = openBackups({ bucket, vault: createVault(new Secret(newVaultKey())), databaseUrl: wrong.href }).make();
    await expect(failed).rejects.toThrow(/^pg_dump failed: .*password authentication failed/);
    await expect(failed).rejects.not.toThrow("not-the-password");
    expect(files.size).toBe(0);
  });
});

describe("the way to the database", () => {
  it.each([
    ["postgres://ann:p%40ss%25@db.example:6000/net", { PGHOST: "db.example", PGPORT: "6000", PGUSER: "ann", PGPASSWORD: "p@ss%", PGDATABASE: "net" }],
    ["postgresql://ann:100%@db.example/net", { PGHOST: "db.example", PGPORT: "5432", PGPASSWORD: "100%" }],
    ["postgres://ann:x@[2001:db8::1]/net", { PGHOST: "2001:db8::1" }],
    ["postgres://ann:x@db.example/net?sslmode=disable", { PGSSLMODE: "disable" }],
    ["postgres://ann:x@db.example/net?sslmode=no-verify", { PGSSLMODE: "require" }],
    ["postgres://ann:x@db.example/net?sslmode=verify-full", { PGSSLMODE: "verify-full", PGSSLROOTCERT: "system" }],
  ])("is the same for Postgres's own tools: %s", (url, expected) => {
    expect(connectionOf(url)).toMatchObject(expected);
    if (!url.includes("sslmode")) expect(connectionOf(url)).not.toHaveProperty("PGSSLMODE");
  });
});

describe("keeping backups", () => {
  const nameAt = (at: number): string => `browsernet-backups/${new Date(at).toISOString().slice(0, 19).replaceAll(":", "-")}Z.dump`;
  const START = Date.parse("2026-12-24T03:00:00Z");

  it("deletes what is older than a month, but never the last seven", async () => {
    const { files, bucket } = memoryBucket();
    let now = START;
    const backups = openBackups({ bucket, vault: createVault(new Secret(newVaultKey())), databaseUrl: "postgres://nobody@localhost/none", clock: () => now });
    for (let day = 0; day < 40; day += 1) files.set(nameAt(START - day * DAY_MS), Buffer.alloc(1));
    files.set("browsernet-backups/notes.txt", Buffer.alloc(1));
    files.set("something-else", Buffer.alloc(1));
    await backups.tidyUp();
    expect((await backups.list()).map(({ at }) => at)).toEqual(Array.from({ length: 31 }, (_, day) => START - day * DAY_MS));
    now += 365 * DAY_MS;
    await backups.tidyUp();
    expect(await backups.list()).toHaveLength(7);
    expect([...files.keys()]).toEqual(expect.arrayContaining(["browsernet-backups/notes.txt", "something-else"]));
  });

  it("makes one although another is dated in the future, and says when old ones cannot be deleted", async () => {
    const made: Backup[] = [{ name: nameAt(START + 90 * DAY_MS), at: START + 90 * DAY_MS }];
    const backups: Backups = {
      list: async () => made,
      make: async () => (made.push({ name: nameAt(START), at: START }), { name: nameAt(START), at: START }),
      tidyUp: () => Promise.reject(new Error("not allowed")),
      restore: () => Promise.reject(new Error("not here")),
    };
    const [say, report] = [vi.fn(), vi.fn()];
    const list = vi.spyOn(backups, "list");
    const keeper = keepBackups(backups, { clock: () => START, firstMs: 1, everyMs: 5, say, report });
    onTestFinished(() => keeper.close());
    await until(() => expect(list.mock.calls.length).toBeGreaterThan(4));
    expect(made).toHaveLength(2);
    expect(say.mock.calls).toEqual([["A backup was made."]]);
    expect(report.mock.calls).toEqual([["delete old backups", new Error("not allowed")]]);
  });

  it("does not wait for a slow storage when BrowserNet stops", async () => {
    let isAsked = false;
    const never = (signal?: AbortSignal): Promise<never> =>
      new Promise((_, reject) => {
        isAsked = true;
        signal?.addEventListener("abort", () => reject(new Error("stopped")));
      });
    const { bucket } = memoryBucket();
    const backups = openBackups({ bucket: { ...bucket, list: (_, signal) => never(signal) }, vault: createVault(new Secret(newVaultKey())), databaseUrl: "postgres://nobody@localhost/none" });
    const report = vi.fn();
    const keeper = keepBackups(backups, { firstMs: 1, say: vi.fn(), report });
    await until(() => expect(isAsked).toBe(true));
    await keeper.close();
    expect(report).not.toHaveBeenCalled();
  });

  it("makes one a day, tries again after a failure, and stops when BrowserNet does", async () => {
    let now = START;
    const made: Backup[] = [];
    let isBroken = true;
    const backups: Backups = {
      list: async () => made.toReversed(),
      make: async () => {
        if (isBroken) throw new Error("no");
        made.push({ name: nameAt(now), at: now });
        return { name: nameAt(now), at: now };
      },
      tidyUp: vi.fn(async () => undefined),
      restore: () => Promise.reject(new Error("not here")),
    };
    const [say, report] = [vi.fn(), vi.fn()];
    const keeper = keepBackups(backups, { clock: () => now, firstMs: 1, everyMs: 5, say, report });
    onTestFinished(() => keeper.close());
    await until(() => expect(report.mock.calls.length).toBeGreaterThan(1));
    expect(keeper.isLate()).toBe(false);
    now += DAY_MS / 6;
    expect(keeper.isLate()).toBe(true);
    isBroken = false;
    await until(() => expect(made).toHaveLength(1));
    await until(() => expect(keeper.isLate()).toBe(false));
    const list = vi.spyOn(backups, "list");
    await until(() => expect(list.mock.calls.length).toBeGreaterThan(5));
    expect(made).toHaveLength(1);
    now += DAY_MS;
    await until(() => expect(made).toHaveLength(2));
    await until(() => expect(backups.tidyUp).toHaveBeenCalledTimes(2));
    isBroken = true;
    now += DAY_MS;
    await until(() => expect(report.mock.calls.length).toBeGreaterThan(3));
    expect(keeper.isLate()).toBe(false);
    now += DAY_MS / 2;
    expect(keeper.isLate()).toBe(true);
    await keeper.close();
    const asked = list.mock.calls.length;
    now += DAY_MS;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(list.mock.calls.length).toBe(asked);
    expect(backups.tidyUp).toHaveBeenCalledTimes(2);
  });
});
