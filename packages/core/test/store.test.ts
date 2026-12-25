import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Purchase, PurchaseState } from "@browsernet/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { verifyChain } from "../src/audit.ts";
import { newPurchaseId } from "../src/ids.ts";
import { openPgliteStore, openPostgresStore } from "../src/index.ts";
import type { NewPurchase, PurchaseRow, Store } from "../src/store.ts";
import { CARD_NUMBER, cleanUp, memoryStore, onCleanUp, orderFor, owner, request, tempDir } from "./fakes.ts";
import { serveOverPostgresProtocol } from "./postgres-wire.ts";

const AT = "2026-12-21T12:00:00.000Z";
const LONG_AGO = "2026-12-20T12:00:00.000Z";

function draft(changes: Partial<NewPurchase> = {}): NewPurchase {
  const purchase: Purchase = {
    id: newPurchaseId(),
    agentId: "agent-1",
    ownerId: owner.id,
    state: "draft",
    request,
    merchantName: "Sandbox Shop",
    hold: null,
    listing: null,
    store: null,
    quote: null,
    payer: "browsernet",
    quoteHash: null,
    approval: null,
    walletApprovalUrl: null,
    walletMaxCharge: null,
    orderCheckedAt: null,
    candidates: [],
    payableSince: null,
    payableUntil: null,
    cautions: [],
    review: null,
    card: null,
    order: null,
    failure: null,
    handoff: null,
    createdAt: AT,
    updatedAt: AT,
    submittedAt: null,
    settledAt: null,
  };
  return { purchase, idempotencyHash: purchase.id, requestHash: "r", ...changes };
}

async function walk(store: Store, ...states: PurchaseState[]): Promise<PurchaseRow> {
  let { row } = await store.insert(draft());
  for (const to of states) row = (await store.apply(row, { to }, AT)) ?? row;
  return row;
}

function approval(total: number) {
  return { id: "apr_x", quoteHash: "0".repeat(64), merchantId: "sandbox", total, currency: "USD", approvedBy: owner.id, approvedAt: AT, expiresAt: AT };
}

afterEach(cleanUp);

/** The same expectations for both drivers. The Postgres one speaks the real wire protocol, but to PGlite. */
describe.each([
  ["PGlite", memoryStore],
  [
    "pg driver over the wire to PGlite",
    async () => {
      const server = await serveOverPostgresProtocol();
      onCleanUp(server.close);
      const store = await openPostgresStore({ connectionString: server.connectionString });
      onCleanUp(() => store.close());
      return store;
    },
  ],
])("store on %s", (_name, open) => {
  it("lets one of several identical compare-and-swaps win", async () => {
    const store = await open();
    const row = await walk(store, "quoted", "awaiting_approval");
    const results = await Promise.all(
      (["approved", "abandoned", "failed", "abandoned"] as const).map((to) =>
        store.apply(row, { to, ...(to === "failed" ? { fields: { failure: { code: "INTERNAL", message: "x" } } } : {}) }, AT),
      ),
    );
    expect(results.filter((result) => result !== null)).toHaveLength(1);
    const found = await store.events(row.purchase.id);
    expect(found?.events.map((event) => event.type)).toHaveLength(4);
    expect(found && verifyChain(found.row.purchase, found.events, found.row.auditHead)).toBe(true);
  });

  it("round-trips everything it stores", async () => {
    const store = await open();
    let row = await walk(store, "quoted", "awaiting_approval");
    const routeState = { sessionId: "sess", nested: { list: [1, 2.5, -0.1, null, true], text: "nul \u0000 and \ud83d\ude00 and \ud800" } };
    row = (await store.apply(row, { to: "approved", fields: { approval: approval(9_007_199_254_740_991) }, spendId: "spend_1" }, AT)) ?? row;
    row = (await store.apply(row, { to: "paying" }, AT)) ?? row;
    row = (await store.apply(row, { to: "submitted", routeState, route: "ucp" }, AT)) ?? row;
    row = (await store.apply(row, { to: "confirmed", fields: { order: orderFor() } }, AT)) ?? row;
    expect(await store.get(row.purchase.id)).toEqual(row);
    expect(row).toMatchObject({ route: "ucp", routeState, spendId: "spend_1", spendReleaseDue: false, confirmedAt: AT, version: 7 });
    expect(row.purchase).toMatchObject({ state: "confirmed", submittedAt: AT, settledAt: AT });
    expect(await store.spentSince("USD", LONG_AGO)).toBe(9_007_199_254_740_991);
    expect(await store.spentSince("USD", AT)).toBe(0);
    // Yen and dollars do not add up.
    expect(await store.spentSince("JPY", LONG_AGO)).toBe(0);
    expect(await store.counts()).toEqual({
      states: [{ state: "confirmed", failureCode: null, handoffReason: null, submitted: true, count: 1 }],
      medianApprovalToConfirmedMs: 0,
    });
    expect(await store.unfinished(LONG_AGO)).toEqual([{ id: row.purchase.id, state: "confirmed" }]);
  });

  it("returns the first purchase for a repeated idempotency key, even in a race", async () => {
    const store = await open();
    const results = await Promise.all([1, 2, 3, 4].map(() => store.insert(draft({ idempotencyHash: "same" }))));
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(new Set(results.map((result) => result.row.purchase.id)).size).toBe(1);
  });

  it("lists newest first, filtered and limited", async () => {
    const store = await open();
    const first = await walk(store);
    const second = await walk(store, "quoted");
    const third = await walk(store);
    const ids = async (filter: Partial<Parameters<Store["list"]>[0]>) => (await store.list({ limit: 10, ...filter })).map((row) => row.purchase.id);
    expect(await ids({})).toEqual([third, second, first].map((row) => row.purchase.id));
    expect(await ids({ states: ["draft"], agentId: "agent-1", limit: 1 })).toEqual([third.purchase.id]);
    expect(await ids({ agentId: "agent-9" })).toEqual([]);
    expect(await ids({ states: [] })).toEqual([]);
  });

  it("adds up approvals inside the approving transaction", async () => {
    const store = await open();
    const rows = await Promise.all([1, 2, 3].map(() => walk(store, "quoted", "awaiting_approval")));
    const seen: number[] = [];
    await Promise.all(
      rows.map((row) =>
        store.applyApproval(
          row,
          (spent) => {
            seen.push(spent);
            return { to: "approved", fields: { approval: approval(100) } };
          },
          "USD",
          LONG_AGO,
          AT,
        ),
      ),
    );
    expect(seen).toEqual([0, 100, 200]);
  });

  it("counts what an agent has asked for even when the requests arrive together", async () => {
    const store = await open();
    const ask = (limits: Parameters<Store["insert"]>[1]) => Promise.allSettled([1, 2, 3, 4, 5].map(() => store.insert(draft(), limits)));
    const kept = (results: PromiseSettledResult<unknown>[]) => results.filter(({ status }) => status === "fulfilled").length;
    expect(kept(await ask({ waiting: 2 }))).toBe(2);
    expect(kept(await ask({ recent: { count: 3, since: LONG_AGO } }))).toBe(1);
    // These are not from after that moment, so none of them counts.
    expect(kept(await ask({ recent: { count: 3, since: AT } }))).toBe(5);
  });

  it("gives an order to one of two purchases that want it at the same moment", async () => {
    const store = await open();
    const rows = await Promise.all([1, 2].map(() => walk(store, "quoted", "awaiting_approval", "approved", "paying", "handed_off")));
    const claims = await Promise.all(
      rows.map((row) => store.applyClaim(row, (others) => (others.some(({ purchase }) => purchase.order !== null) ? null : { to: "confirmed", fields: { order: orderFor() } }), AT)),
    );
    expect(claims.map((claim) => claim?.changed).toSorted()).toEqual([false, true]);
  });

  it("leaves nothing behind when a change is refused", async () => {
    const store = await open();
    const row = await walk(store, "quoted", "awaiting_approval", "approved", "paying");
    await expect(store.apply(row, { to: "submitted", routeState: { note: CARD_NUMBER } }, AT)).rejects.toThrow("card number");
    await expect(store.apply(row, { to: "submitted", data: { note: "4111 1111 1111 1111" } }, AT)).rejects.toThrow("card number");
    await expect(store.apply(row, { to: "confirmed" }, AT)).rejects.toThrow("Illegal transition paying -> confirmed");
    await expect(store.apply(row, { spendId: "spend_1" }, AT)).rejects.toThrow("needs an audit event");
    await expect(store.append(row.purchase.id, [{ actor: "system", type: "x", data: { pan: 4111111111111111 } }], AT)).rejects.toThrow("card number");
    expect(await store.get(row.purchase.id)).toEqual(row);
  });
});

describe("persistence and tampering", () => {
  it("creates missing parent directories and reads its data back after a reopen", async () => {
    const dataDir = join(await tempDir(), "deep", "db");
    const store = await openPgliteStore({ dataDir });
    // Nobody else on this computer has to know what the owner buys.
    expect((await stat(dirname(dataDir))).mode & 0o777).toBe(0o700);
    const row = await walk(store, "quoted");
    await store.close();
    await store.close();
    await expect(store.get(row.purchase.id)).rejects.toThrow("closed");
    const again = await openPgliteStore({ dataDir });
    onCleanUp(() => again.close());
    expect(await again.get(row.purchase.id)).toEqual(row);
  });

  it("refuses to change audit events, and notices when somebody does it anyway", async () => {
    const dataDir = join(await tempDir(), "db");
    const store = await openPgliteStore({ dataDir });
    const row = await walk(store, "quoted", "awaiting_approval");
    const { id: approvalId, ...approved } = approval(100);
    const { purchase } = (await store.apply(row, { to: "approved", fields: { approval: { id: approvalId, ...approved } }, data: approved }, AT)) ?? row;
    await store.close();

    const intactAfter = async (sql: string): Promise<boolean> => {
      const db = await PGlite.create({ dataDir });
      await expect(db.exec("UPDATE audit_events SET actor = 'owner'")).rejects.toThrow("append-only");
      await expect(db.exec("DELETE FROM audit_events")).rejects.toThrow("append-only");
      await expect(db.exec("TRUNCATE audit_events")).rejects.toThrow("append-only");
      await db.exec(`BEGIN; ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only; SAVEPOINT s; ${sql}; ALTER TABLE audit_events ENABLE TRIGGER audit_events_append_only; COMMIT`);
      await db.close();
      const reopened = await openPgliteStore({ dataDir });
      const found = await reopened.events(purchase.id);
      await reopened.close();
      return found !== null && found.complete && verifyChain(found.row.purchase, found.events, found.row.auditHead);
    };
    const inBody = (from: string, to: string): string => `UPDATE purchases SET body = replace(body, '${from}', '${to}')`;

    expect(await intactAfter("SELECT 1")).toBe(true);
    expect(await intactAfter("UPDATE audit_events SET data = '{\"from\":\"draft\",\"x\":1}' WHERE seq = 2")).toBe(false);
    expect(await intactAfter("UPDATE audit_events SET data = '{\"from\":\"draft\"}' WHERE seq = 2")).toBe(true);
    // What the owner approved is stored next to the log, and must not drift away from it.
    expect(await intactAfter(inBody('"total":100', '"total":999'))).toBe(false);
    expect(await intactAfter(inBody('"total":999', '"total":100'))).toBe(true);
    // Something that is no event any more is reported, and does not keep the owner from seeing the rest.
    expect(await intactAfter("UPDATE audit_events SET actor = 'nobody' WHERE seq = 3")).toBe(false);
    expect(await intactAfter("UPDATE audit_events SET actor = 'system', data = 'no json' WHERE seq = 3")).toBe(false);
    expect(await intactAfter("DELETE FROM audit_events WHERE seq = 4")).toBe(false);
  });
});
