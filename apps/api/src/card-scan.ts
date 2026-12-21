import type { openPgliteStore } from "@browsernet/core";

type Store = Awaited<ReturnType<typeof openPgliteStore>>;

/** The card the sandbox wallet and Link's test mode issue, and Stripe's general test card. */
const TEST_CARDS = ["4000009990001984", "4242424242424242"];
const CARD = new RegExp(TEST_CARDS.map((card) => [...card].join("[\\s.-]?")).join("|"));
const EVERY_ROW = 1_000_000;

export function containsTestCard(value: unknown): boolean {
  return CARD.test(typeof value === "string" ? value : (JSON.stringify(value) ?? ""));
}

/**
 * Searches what the store holds and names each place as "table.column of purchase". Core has no raw
 * query for this, so it goes through the store's own readers. They return every text and JSON column
 * except `idempotency_hash`, and `purchases.body` as it looks after parsing with PurchaseSchema.
 */
export function createCardScanner(store: Pick<Store, "list" | "events">): () => Promise<string[]> {
  // Every change to a row adds an audit event, so an unchanged head means there is nothing new to read.
  const scanned = new Map<string, { head: string; findings: string[] }>();

  return async () => {
    for (const { purchase, auditHead } of await store.list({ limit: EVERY_ROW })) {
      const { id } = purchase;
      if (scanned.get(id)?.head === auditHead.hash) continue;
      const stored = await store.events(id);
      if (stored === null) continue;
      const { row, events } = stored;
      const places: [string, unknown][] = [
        ["purchases.body", row.purchase],
        ["purchases.route_state", row.routeState],
        ["purchases.spend_id", row.spendId],
        ["purchases.request_hash", row.requestHash],
        ["audit_events", events],
      ];
      const findings = places.filter(([, value]) => containsTestCard(value)).map(([place]) => `${place} of ${id}`);
      scanned.set(id, { head: row.auditHead.hash, findings });
    }
    return [...scanned.values()].flatMap((entry) => entry.findings);
  };
}
