import { randomUUID } from "node:crypto";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { type Purchase, PurchaseSchema } from "@browsernet/contracts";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { createArea, type Database, dropArea, inArea, openPglite, openPostgres, openStore, type Store } from "../src/index.ts";
import { serveOverPostgresProtocol } from "./postgres-wire.ts";

const NOW = "2026-03-04T10:00:00.000Z";

const purchase = (id: string): Purchase =>
  PurchaseSchema.parse({
    id,
    agentId: "agent-texts",
    ownerId: "owner",
    state: "draft",
    request: { merchantId: "store.example", sku: "sku-1", quantity: 1, maxTotal: 5_000, reason: "asked for" },
    merchantName: "Store",
    quote: null,
    quoteHash: null,
    approval: null,
    walletApprovalUrl: null,
    card: null,
    order: null,
    failure: null,
    handoff: null,
    createdAt: NOW,
    updatedAt: NOW,
    submittedAt: null,
    settledAt: null,
  });

const kinds: [string, () => Promise<{ database: Database; end: () => Promise<void> }>][] = [
  ["PGlite", async () => {
    const database = await openPglite();
    return { database, end: () => database.close() };
  }],
  ["Postgres", async () => {
    const server = await serveOverPostgresProtocol();
    const database = openPostgres(server);
    return { database, end: async () => {
      await database.close();
      await server.close();
    } };
  }],
];

describe.each(kinds)("areas of one database, with %s", (_name, open) => {
  let database: Database;
  let end: () => Promise<void>;
  beforeEach(async () => void ({ database, end } = await open()));
  afterEach(() => end());

  async function storeOf(area: string): Promise<Store> {
    await createArea(database, area);
    return openStore(inArea(database, area));
  }
  const add = (store: Store, id: string, idempotencyHash = "same", limits = {}) => store.insert({ purchase: purchase(id), idempotencyHash, requestHash: "same" }, limits);

  it("keeps the purchases of two people apart, also under the same agent and key", async () => {
    const [ann, ben] = [await storeOf("person_ann"), await storeOf("person_ben")];
    const [hers, his] = [`pur_${randomUUID()}`, `pur_${randomUUID()}`];
    expect(await add(ann, hers)).toMatchObject({ created: true });
    expect(await add(ben, his)).toMatchObject({ created: true, row: { purchase: { id: his } } });
    expect((await ann.list({ limit: 10 })).map(({ purchase: { id } }) => id)).toEqual([hers]);
    expect((await ben.list({ limit: 10 })).map(({ purchase: { id } }) => id)).toEqual([his]);
    expect(await ben.get(hers)).toBeNull();
    expect(await ben.events(hers)).toBeNull();
    expect(await ben.unfinished(NOW)).toEqual([{ id: his, state: "draft" }]);
    expect((await ben.counts()).states).toEqual([expect.objectContaining({ state: "draft", count: 1 })]);
    const row = await ann.get(hers);
    if (row === null) throw new Error("It is gone");
    expect(await ben.apply(row, { to: "failed" }, NOW)).toBeNull();
    await expect(ben.append(hers, [{ actor: "system", type: "note", data: {} }], NOW)).rejects.toThrow();
  });

  it("counts one person's limits without the other's requests", async () => {
    const [ann, ben] = [await storeOf("person_ann"), await storeOf("person_ben")];
    await add(ann, `pur_${randomUUID()}`, "one", { waiting: 1 });
    await expect(add(ann, `pur_${randomUUID()}`, "two", { waiting: 1 })).rejects.toThrow("limit");
    await expect(add(ben, `pur_${randomUUID()}`, "two", { waiting: 1 })).resolves.toMatchObject({ created: true });
  });

  it("leaves nothing behind on the connection, and finds nothing outside", async () => {
    const ann = await storeOf("person_ann");
    await add(ann, `pur_${randomUUID()}`);
    await expect(database.query("SELECT * FROM purchases")).rejects.toThrow(/purchases/);
    await expect(inArea(database, "person_nobody").query("SELECT * FROM purchases")).rejects.toThrow(/purchases/);
    await expect(inArea(database, "person_nobody").query("CREATE TABLE purchases (id text)")).rejects.toThrow();
    expect(await inArea(database, "person_ann").query("SELECT id FROM purchases")).toHaveLength(1);
    await expect(database.query("SELECT * FROM purchases")).rejects.toThrow(/purchases/);
  });

  it("deletes one person and leaves the others", async () => {
    const [ann, ben] = [await storeOf("person_ann"), await storeOf("person_ben")];
    const his = `pur_${randomUUID()}`;
    await add(ann, `pur_${randomUUID()}`);
    await add(ben, his);
    await ann.close();
    // Its audit log cannot be changed, but it goes as a whole.
    await dropArea(database, "person_ann");
    await expect(inArea(database, "person_ann").query("SELECT * FROM purchases")).rejects.toThrow(/purchases/);
    expect(await ben.get(his)).toMatchObject({ purchase: { id: his } });
    expect(await (await storeOf("person_ann")).list({ limit: 10 })).toEqual([]);
  });

  it("closes one person's store without the database", async () => {
    const [ann, ben] = [await storeOf("person_ann"), await storeOf("person_ben")];
    await ann.close();
    await expect(ann.list({ limit: 1 })).rejects.toThrow("closed");
    expect(await ben.list({ limit: 1 })).toEqual([]);
  });
});

it.each(["", "public", "pg_temp", "information_schema", "Person", 'a"; DROP SCHEMA public; --', "a b", "x".repeat(61), "person-1"])("does not take %j for the name of an area", async (name) => {
  const database = await openPglite();
  try {
    expect(() => inArea(database, name)).toThrow("no name");
    await expect(createArea(database, name)).rejects.toThrow("no name");
    await expect(dropArea(database, name)).rejects.toThrow("no name");
  } finally {
    await database.close();
  }
});

describe("a lost connection to Postgres", () => {
  it("fails what was under way, and nothing after it", async () => {
    const server = await serveOverPostgresProtocol();
    const database = openPostgres(server);
    onTestFinished(async () => {
      await database.close();
      await server.close();
    });
    await database.query("CREATE TABLE things (name text)");
    for (const isBusy of [false, true]) {
      const work = database.transaction(async (sql) => {
        await sql.query("INSERT INTO things VALUES ('half')");
        server.cutOff();
        // While nothing is asked of the connection, and while an answer is due.
        if (!isBusy) await new Promise((resolve) => setTimeout(resolve, 50));
        await sql.query("INSERT INTO things VALUES ('done')");
      });
      await expect(work).rejects.toThrow();
    }
    // This Postgres is a stand-in with one session, which only ends a transaction when it is told to.
    await database.query("ROLLBACK");
    expect(await database.query("SELECT name FROM things")).toEqual([]);
    expect(await database.transaction((sql) => sql.query("SELECT 1 AS one"))).toEqual([{ one: 1 }]);
  });

  it("does not wait for a server that has gone without a word", async () => {
    // Takes connections and never says anything, as if its answers got lost on the way.
    const sockets = new Set<Socket>();
    const real = await serveOverPostgresProtocol();
    let isSilent = false;
    let unanswered = "";
    const between = createServer((socket) => {
      const { port } = new URL(real.connectionString);
      const onward = connect(Number(port), "127.0.0.1");
      for (const end of [socket, onward]) sockets.add(end.on("error", () => undefined));
      socket.on("data", (data) => void (isSilent ? (unanswered += data.toString("latin1")) : onward.write(data)));
      onward.on("data", (data) => !isSilent && socket.write(data));
      socket.on("close", () => onward.destroy());
    });
    await new Promise<void>((resolve) => between.listen(0, "127.0.0.1", resolve));
    const url = new URL(real.connectionString);
    // listen() resolved on a TCP port, so the address is never a pipe name or null.
    url.port = String((between.address() as AddressInfo).port);
    const database = openPostgres({ connectionString: url.href, answerTimeoutMs: 300 });
    onTestFinished(async () => {
      await database.close();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => between.close(resolve));
      await real.close();
    });
    expect(await database.query("SELECT 1 AS one")).toEqual([{ one: 1 }]);
    const work = database.transaction(async (sql) => {
      isSilent = true;
      return sql.query("SELECT 2 AS two");
    });
    await expect(work).rejects.toThrow("timeout");
    // It does not go on to wait for the end of the transaction as well.
    expect(unanswered).toContain("SELECT 2");
    expect(unanswered).not.toContain("ROLLBACK");
    isSilent = false;
    // This Postgres is a stand-in with one session, which only ends a transaction when it is told to.
    await database.query("ROLLBACK");
    expect(await database.query("SELECT 3 AS three")).toEqual([{ three: 3 }]);
  });
});
