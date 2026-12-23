import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import {
  AuditEventSchema,
  canTransition,
  isSettled,
  PurchaseSchema,
  PurchaseStateSchema,
  RouteKindSchema,
  type AuditEvent,
  type Purchase,
  type PurchaseState,
  type RouteKind,
  type RouteState,
} from "@browsernet/contracts";
import pg from "pg";
import { z } from "zod";
import { CHAIN_START, chainEvents, plainJson, type ChainHead, type NewEvent } from "./audit.ts";
import { assertNoCardNumbers } from "./text.ts";

/**
 * JSON is kept as TEXT, not JSONB: the audit hash covers the exact value, and JSONB rejects strings
 * that JSON allows. The columns next to `body` exist for queries and are always derived from it.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS purchases (
  id text PRIMARY KEY,
  row_no bigint GENERATED ALWAYS AS IDENTITY,
  agent_id text NOT NULL,
  idempotency_hash text NOT NULL,
  request_hash text NOT NULL,
  state text NOT NULL,
  version integer NOT NULL,
  body text NOT NULL,
  route text,
  route_state text,
  spend_id text,
  spend_release_due boolean NOT NULL DEFAULT false,
  failure_code text,
  handoff_reason text,
  quote_expires_at timestamptz,
  approved_total bigint,
  approved_at timestamptz,
  submitted_at timestamptz,
  confirmed_at timestamptz,
  settled_at timestamptz,
  audit_seq integer NOT NULL,
  audit_head text NOT NULL,
  UNIQUE (agent_id, idempotency_hash)
);
CREATE INDEX IF NOT EXISTS purchases_state ON purchases (state);
CREATE INDEX IF NOT EXISTS purchases_agent ON purchases (agent_id, row_no);
CREATE TABLE IF NOT EXISTS audit_events (
  purchase_id text NOT NULL REFERENCES purchases (id),
  seq integer NOT NULL,
  at text NOT NULL,
  actor text NOT NULL,
  type text NOT NULL,
  data text NOT NULL,
  prev_hash text NOT NULL,
  hash text NOT NULL,
  PRIMARY KEY (purchase_id, seq)
);
CREATE OR REPLACE FUNCTION browsernet_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit events are append-only';
END
$$;
CREATE OR REPLACE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION browsernet_append_only();
CREATE OR REPLACE TRIGGER audit_events_keep BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION browsernet_append_only();
`;

/** First key of every advisory lock core takes, so that other users of the database do not collide with it. */
const LOCK_SPACE = 4207;
const LOCK_SCHEMA = 1;
const LOCK_APPROVALS = 2;
const LOCK_ORDERS = 3;
/** Its second key is the agent. */
const LOCK_SPACE_AGENTS = 4208;

/** Purchases whose approved total counts against the daily cap. */
const COUNTED_STATES: readonly PurchaseState[] = ["approved", "paying", "submitted", "handed_off", "confirmed"];

/** States in which the owner has the item, may have it, or is about to buy it. Requests made at the same moment count too. */
const MAYBE_BOUGHT_STATES: readonly PurchaseState[] = ["draft", "on_hold", "quoted", "awaiting_approval", "approved", "paying", "submitted", "handed_off", "confirmed"];

type Param = string | number | boolean | null;

interface Sql {
  query(text: string, params?: Param[]): Promise<unknown[]>;
}

interface Driver extends Sql {
  /** Commits before it resolves. When it rejects, the caller must assume nothing about the commit. */
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface PurchaseRow {
  purchase: Purchase;
  version: number;
  requestHash: string;
  route: RouteKind | null;
  routeState: RouteState | null;
  spendId: string | null;
  spendReleaseDue: boolean;
  confirmedAt: string | null;
  auditHead: ChainHead;
}

type PurchaseFields = Partial<Pick<Purchase, "hold" | "listing" | "quote" | "quoteHash" | "approval" | "walletApprovalUrl" | "walletMaxCharge" | "card" | "order" | "candidates" | "payableUntil" | "merchantName" | "cautions" | "review" | "failure" | "handoff">>;

/** One atomic step: at most one state transition, the fields that go with it, and its audit events. */
export interface Change {
  /** The store writes the `state.<to>` event itself, so no transition can happen without one. */
  to?: PurchaseState;
  actor?: AuditEvent["actor"];
  /** Data of the `state.<to>` event. */
  data?: Record<string, unknown>;
  fields?: PurchaseFields;
  route?: RouteKind;
  routeState?: RouteState;
  spendId?: string;
  /** Marks the spend for cancelling. Defaults to true when the purchase fails or is abandoned. */
  releaseSpend?: boolean;
  /** Further events, written after the state event. */
  events?: NewEvent[];
}

export interface NewPurchase {
  purchase: Purchase;
  idempotencyHash: string;
  requestHash: string;
}

/** What one agent may do before the owner has to decide or time has to pass. */
export interface AgentLimits {
  waiting?: number | undefined;
  recent?: { count: number; since: string } | undefined;
}

export interface HistoryQuery {
  /** The purchase that is being quoted, which does not count. */
  id: string;
  merchantId: string;
  sku: string;
  similarSince: string;
  ordersSince: string;
}

export interface StateCount {
  state: PurchaseState;
  failureCode: string | null;
  handoffReason: string | null;
  submitted: boolean;
  count: number;
}

/** Only `close` is meant for callers. Everything else is internal to core and may change. */
export interface Store {
  close(): Promise<void>;
  readonly closed: boolean;
  /**
   * Inserts, or returns the purchase that already holds this agent's idempotency key. Throws AgentLimitError
   * when a new one would go beyond `limits`.
   */
  insert(entry: NewPurchase, limits?: AgentLimits): Promise<{ row: PurchaseRow; created: boolean }>;
  get(id: string): Promise<PurchaseRow | null>;
  list(filter: { agentId?: string; states?: PurchaseState[]; limit: number }): Promise<PurchaseRow[]>;
  /** Null when the row is no longer at the state and version that `seen` was read at. */
  apply(seen: PurchaseRow, change: Change, at: string): Promise<PurchaseRow | null>;
  /** Like `apply`, but picks the change from what other approvals since `since` add up to, one approval at a time. */
  applyApproval(seen: PurchaseRow, decide: (spent: number) => Change, currency: string, since: string, at: string): Promise<PurchaseRow | null>;
  /**
   * Like `apply`, but picks the change knowing the merchant's other purchases that have an order or may still
   * get one. One at a time, so that two purchases cannot both take the same order.
   */
  applyClaim(seen: PurchaseRow, decide: (others: PurchaseRow[]) => Change | null, at: string): Promise<{ row: PurchaseRow; changed: boolean } | null>;
  spentSince(currency: string, since: string): Promise<number>;
  /** What the owner should know about earlier purchases before approving this one. */
  history(query: HistoryQuery): Promise<{ similar: PurchaseRow | null; orders: number; cancelled: number }>;
  /** Records that the merchant still says the same about the order. Not a change, so it leaves no audit event. */
  markChecked(id: string, at: string): Promise<void>;
  /** Adds events without touching the purchase or its version. */
  append(id: string, events: NewEvent[], at: string): Promise<void>;
  /** `complete` is false when something in the log is no longer an event at all, or the row contradicts itself. */
  events(id: string): Promise<{ row: PurchaseRow; events: AuditEvent[]; complete: boolean } | null>;
  /** Everything that still needs work, including what was confirmed, cancelled or abandoned after `watchSince`. */
  unfinished(watchSince: string): Promise<{ id: string; state: PurchaseState }[]>;
  expiredQuotes(now: string): Promise<string[]>;
  /** What has been on hold since then or longer. */
  oldHolds(since: string): Promise<string[]>;
  counts(): Promise<{ states: StateCount[]; medianApprovalToConfirmedMs: number | null }>;
}

export class StoreClosedError extends Error {
  constructor() {
    super("The store is closed");
    this.name = "StoreClosedError";
  }
}

export class AgentLimitError extends Error {
  readonly limit: keyof AgentLimits;

  constructor(limit: keyof AgentLimits) {
    super("The agent has reached its limit");
    this.name = "AgentLimitError";
    this.limit = limit;
  }
}

const TimestampSchema = z.union([z.date(), z.string()]).transform((value) => new Date(value).toISOString());
/** `bigint` and `numeric` arrive as strings from pg and as numbers from PGlite. */
const NumericSchema = z.union([z.number(), z.string()]).transform(Number).pipe(z.number());

const RowSchema = z
  .object({
    body: z.string().transform((text) => PurchaseSchema.parse(JSON.parse(text))),
    version: z.number().int(),
    request_hash: z.string(),
    route: RouteKindSchema.nullable(),
    route_state: z
      .string()
      .transform((text) => z.record(z.string(), z.unknown()).parse(JSON.parse(text)))
      .nullable(),
    spend_id: z.string().nullable(),
    spend_release_due: z.boolean(),
    confirmed_at: TimestampSchema.nullable(),
    audit_seq: z.number().int(),
    audit_head: z.string(),
  })
  .transform(
    (row): PurchaseRow => ({
      purchase: row.body,
      version: row.version,
      requestHash: row.request_hash,
      route: row.route,
      routeState: row.route_state,
      spendId: row.spend_id,
      spendReleaseDue: row.spend_release_due,
      confirmedAt: row.confirmed_at,
      auditHead: { seq: row.audit_seq, hash: row.audit_head },
    }),
  );

const EventRowSchema = z
  .object({
    purchase_id: z.string(),
    seq: z.number().int(),
    at: z.string(),
    actor: z.string(),
    type: z.string(),
    data: z.string().transform((text, ctx): unknown => {
      try {
        return JSON.parse(text);
      } catch {
        ctx.addIssue({ code: "custom", message: "not JSON" });
        return z.NEVER;
      }
    }),
    prev_hash: z.string(),
    hash: z.string(),
  })
  .transform(({ purchase_id, prev_hash, ...rest }) => ({ ...rest, purchaseId: purchase_id, prevHash: prev_hash }))
  .pipe(AuditEventSchema);

const ROW_COLUMNS = "body, version, request_hash, route, route_state, spend_id, spend_release_due, confirmed_at, audit_seq, audit_head";

function placeholders(count: number, from: number): string {
  return Array.from({ length: count }, (_, i) => `$${from + i}`).join(", ");
}

const MAX_ROUTE_STATE_LENGTH = 64 * 1024;

/** Route state as it will be stored. Throws CardDataError, or RangeError when it is implausibly large. */
export function storableRouteState(routeState: RouteState): RouteState {
  const plain = plainJson(routeState);
  assertNoCardNumbers(plain, "route state");
  if (JSON.stringify(plain).length > MAX_ROUTE_STATE_LENGTH) throw new RangeError("Refused to store route state: it is too large");
  return plain;
}

/** The purchase after a change, with the timestamps and clean-ups every transition implies. */
function nextPurchase(current: Purchase, change: Change, at: string): Purchase {
  const next: Purchase = { ...current, ...change.fields, updatedAt: at };
  // An order only ever comes from the merchant's answer, so recording one is also a check.
  if (change.fields?.order != null) next.orderCheckedAt = at;
  if (change.to === undefined) return next;
  if (!canTransition(current.state, change.to)) throw new Error(`Illegal transition ${current.state} -> ${change.to}`);
  next.state = change.to;
  if (change.to === "submitted") next.submittedAt = at;
  if (isSettled(change.to)) next.settledAt = at;
  if (next.handoff?.reason === "OWNER_PAYMENT" && change.to === "handed_off") next.payableSince ??= at;
  if (change.to !== "on_hold") next.hold = null;
  if (change.to !== "approved") next.walletApprovalUrl = null;
  if (change.to !== "handed_off") {
    next.handoff = null;
    next.candidates = [];
  }
  return next;
}

class SqlStore implements Store {
  readonly #driver: Driver;
  #closing: Promise<void> | null = null;

  constructor(driver: Driver) {
    this.#driver = driver;
  }

  get closed(): boolean {
    return this.#closing !== null;
  }

  close(): Promise<void> {
    this.#closing ??= this.#driver.close();
    return this.#closing;
  }

  #open(): Driver {
    if (this.closed) throw new StoreClosedError();
    return this.#driver;
  }

  async insert({ purchase, idempotencyHash, requestHash }: NewPurchase, { waiting, recent }: AgentLimits = {}): Promise<{ row: PurchaseRow; created: boolean }> {
    return this.#open().transaction(async (sql) => {
      const { request } = purchase;
      const findExisting = async (): Promise<PurchaseRow | null> => {
        const [row] = await sql.query(`SELECT ${ROW_COLUMNS} FROM purchases WHERE agent_id = $1 AND idempotency_hash = $2`, [purchase.agentId, idempotencyHash]);
        return row === undefined ? null : RowSchema.parse(row);
      };
      if (waiting !== undefined || recent !== undefined) {
        // Without the lock, requests that arrive together would not count each other.
        await sql.query("SELECT pg_advisory_xact_lock($1::int, hashtext($2))::text AS locked", [LOCK_SPACE_AGENTS, purchase.agentId]);
        // An answer that got lost may be asked for again, whatever the limits say.
        const row = await findExisting();
        if (row !== null) return { row, created: false };
        const [counts] = await sql.query(
          `SELECT (count(*) FILTER (WHERE state IN ('draft', 'on_hold', 'quoted', 'awaiting_approval')))::int AS waiting,
                  (count(*) FILTER (WHERE (body::json->>'createdAt')::timestamptz > $2::timestamptz))::int AS recent
           FROM purchases WHERE agent_id = $1`,
          [purchase.agentId, recent?.since ?? purchase.createdAt],
        );
        const used = z.object({ waiting: z.number().int(), recent: z.number().int() }).parse(counts);
        if (waiting !== undefined && used.waiting >= waiting) throw new AgentLimitError("waiting");
        if (recent !== undefined && used.recent >= recent.count) throw new AgentLimitError("recent");
      }
      const [event] = chainEvents(purchase.id, { seq: 0, hash: CHAIN_START }, purchase.createdAt, [
        {
          actor: "agent",
          type: `state.${purchase.state}`,
          data: { merchantId: request.merchantId, sku: request.sku, quantity: request.quantity, maxTotal: request.maxTotal },
        },
      ]);
      if (event === undefined) throw new Error("the first audit event is missing");
      const inserted = await sql.query(
        `INSERT INTO purchases (id, agent_id, idempotency_hash, request_hash, state, version, body, audit_seq, audit_head)
         VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8)
         ON CONFLICT (agent_id, idempotency_hash) DO NOTHING
         RETURNING ${ROW_COLUMNS}`,
        [purchase.id, purchase.agentId, idempotencyHash, requestHash, purchase.state, JSON.stringify(purchase), event.seq, event.hash],
      );
      if (inserted.length > 0) {
        await writeEvents(sql, [event]);
        return { row: RowSchema.parse(inserted[0]), created: true };
      }
      const existing = await findExisting();
      if (existing === null) throw new Error("the conflicting purchase is missing");
      return { row: existing, created: false };
    });
  }

  async get(id: string): Promise<PurchaseRow | null> {
    const [row] = await this.#open().query(`SELECT ${ROW_COLUMNS} FROM purchases WHERE id = $1`, [id]);
    return row === undefined ? null : RowSchema.parse(row);
  }

  async list({ agentId, states, limit }: { agentId?: string; states?: PurchaseState[]; limit: number }): Promise<PurchaseRow[]> {
    if (states?.length === 0) return [];
    const params: Param[] = [limit];
    const where: string[] = [];
    if (agentId !== undefined) where.push(`agent_id = $${params.push(agentId)}`);
    if (states !== undefined) {
      where.push(`state IN (${placeholders(states.length, params.length + 1)})`);
      params.push(...states);
    }
    const filter = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = await this.#open().query(`SELECT ${ROW_COLUMNS} FROM purchases ${filter} ORDER BY row_no DESC LIMIT $1`, params);
    return rows.map((row) => RowSchema.parse(row));
  }

  async apply(seen: PurchaseRow, change: Change, at: string): Promise<PurchaseRow | null> {
    return this.#open().transaction(async (sql) => {
      const current = await lockIfUnchanged(sql, seen);
      return current === null ? null : writeChange(sql, current, change, at);
    });
  }

  async applyApproval(seen: PurchaseRow, decide: (spent: number) => Change, currency: string, since: string, at: string): Promise<PurchaseRow | null> {
    return this.#open().transaction(async (sql) => {
      // Row locks cannot serialize approvals of different purchases, and each must see the others' totals.
      await sql.query("SELECT pg_advisory_xact_lock($1::int, $2::int)::text AS locked", [LOCK_SPACE, LOCK_APPROVALS]);
      const current = await lockIfUnchanged(sql, seen);
      return current === null ? null : writeChange(sql, current, decide(await sumApproved(sql, currency, since)), at);
    });
  }

  async applyClaim(seen: PurchaseRow, decide: (others: PurchaseRow[]) => Change | null, at: string): Promise<{ row: PurchaseRow; changed: boolean } | null> {
    return this.#open().transaction(async (sql) => {
      await sql.query("SELECT pg_advisory_xact_lock($1::int, $2::int)::text AS locked", [LOCK_SPACE, LOCK_ORDERS]);
      const current = await lockIfUnchanged(sql, seen);
      if (current === null) return null;
      const others = await sql.query(
        `SELECT ${ROW_COLUMNS} FROM purchases
         WHERE id <> $1 AND body::json->'request'->>'merchantId' = $2 AND (state = 'handed_off' OR body::json->>'order' IS NOT NULL)`,
        [seen.purchase.id, seen.purchase.request.merchantId],
      );
      const change = decide(others.map((row) => RowSchema.parse(row)));
      return change === null ? { row: current, changed: false } : { row: await writeChange(sql, current, change, at), changed: true };
    });
  }

  async spentSince(currency: string, since: string): Promise<number> {
    return sumApproved(this.#open(), currency, since);
  }

  async history({ id, merchantId, sku, similarSince, ordersSince }: HistoryQuery): ReturnType<Store["history"]> {
    const sql = this.#open();
    const [similar] = await sql.query(
      `SELECT ${ROW_COLUMNS} FROM purchases
       WHERE id <> $1 AND body::json->'request'->>'merchantId' = $2 AND body::json->'request'->>'sku' = $3
         AND (body::json->>'createdAt')::timestamptz >= $4::timestamptz
         AND state IN (${placeholders(MAYBE_BOUGHT_STATES.length, 5)})
       ORDER BY row_no DESC LIMIT 1`,
      [id, merchantId, sku, similarSince, ...MAYBE_BOUGHT_STATES],
    );
    const [counts] = await sql.query(
      // What the owner paid for has no submission of its own, so its approval stands in for that.
      `SELECT count(*)::int AS orders, (count(*) FILTER (WHERE state = 'cancelled'))::int AS cancelled FROM purchases
       WHERE state IN ('confirmed', 'cancelled') AND body::json->'request'->>'merchantId' = $1
         AND coalesce(submitted_at, approved_at) >= $2::timestamptz`,
      [merchantId, ordersSince],
    );
    return {
      similar: similar === undefined ? null : RowSchema.parse(similar),
      ...z.object({ orders: z.number().int(), cancelled: z.number().int() }).parse(counts),
    };
  }

  async markChecked(id: string, at: string): Promise<void> {
    await this.#open().transaction(async (sql) => {
      // The lock keeps a change that is being written from being overwritten with the older body.
      const [row] = await sql.query(`SELECT ${ROW_COLUMNS} FROM purchases WHERE id = $1 FOR UPDATE`, [id]);
      if (row === undefined) return;
      await sql.query("UPDATE purchases SET body = $2 WHERE id = $1", [id, JSON.stringify({ ...RowSchema.parse(row).purchase, orderCheckedAt: at })]);
    });
  }

  async append(id: string, events: NewEvent[], at: string): Promise<void> {
    await this.#open().transaction(async (sql) => {
      const [row] = await sql.query("SELECT audit_seq, audit_head FROM purchases WHERE id = $1 FOR UPDATE", [id]);
      const head = z.object({ audit_seq: z.number().int(), audit_head: z.string() }).parse(row);
      const chained = chainEvents(id, { seq: head.audit_seq, hash: head.audit_head }, at, events);
      const last = chained.at(-1);
      if (last === undefined) return;
      await writeEvents(sql, chained);
      await sql.query("UPDATE purchases SET audit_seq = $2, audit_head = $3 WHERE id = $1", [id, last.seq, last.hash]);
    });
  }

  async events(id: string): ReturnType<Store["events"]> {
    return this.#open().transaction(async (sql) => {
      // The lock keeps the chain and its recorded head from being read on either side of an append.
      const [found] = await sql.query(`SELECT ${ROW_COLUMNS}, state FROM purchases WHERE id = $1 FOR UPDATE`, [id]);
      if (found === undefined) return null;
      const row = RowSchema.parse(found);
      const { state } = z.object({ state: z.string() }).parse(found);
      const rows = await sql.query("SELECT purchase_id, seq, at, actor, type, data, prev_hash, hash FROM audit_events WHERE purchase_id = $1 ORDER BY seq", [id]);
      const events = rows.flatMap((event) => EventRowSchema.safeParse(event).data ?? []);
      return { row, events, complete: events.length === rows.length && state === row.purchase.state };
    });
  }

  async unfinished(watchSince: string): Promise<{ id: string; state: PurchaseState }[]> {
    const rows = await this.#open().query(
      `SELECT id, state FROM purchases
       WHERE state IN ('draft', 'on_hold', 'quoted', 'approved', 'paying', 'submitted', 'handed_off')
          OR spend_release_due
          OR (state IN ('confirmed', 'cancelled') AND settled_at >= $1::timestamptz)
          OR (state = 'abandoned' AND body::json->>'payableSince' IS NOT NULL AND settled_at >= $1::timestamptz)
       ORDER BY row_no`,
      [watchSince],
    );
    return rows.map((row) => z.object({ id: z.string(), state: PurchaseStateSchema }).parse(row));
  }

  async expiredQuotes(now: string): Promise<string[]> {
    const rows = await this.#open().query("SELECT id FROM purchases WHERE state = 'awaiting_approval' AND quote_expires_at <= $1::timestamptz", [now]);
    return rows.map((row) => z.object({ id: z.string() }).parse(row).id);
  }

  async oldHolds(since: string): Promise<string[]> {
    const rows = await this.#open().query("SELECT id FROM purchases WHERE state = 'on_hold' AND (body::json->>'updatedAt')::timestamptz <= $1::timestamptz", [since]);
    return rows.map((row) => z.object({ id: z.string() }).parse(row).id);
  }

  async counts(): Promise<{ states: StateCount[]; medianApprovalToConfirmedMs: number | null }> {
    const sql = this.#open();
    const states = await sql.query(
      // Both of these states come with an order, and an order was paid for by somebody.
      `SELECT state, failure_code, handoff_reason, submitted_at IS NOT NULL OR state IN ('confirmed', 'cancelled') AS submitted, count(*)::int AS n
       FROM purchases GROUP BY 1, 2, 3, 4`,
    );
    const [median] = await sql.query(
      `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY (extract(epoch FROM confirmed_at - approved_at) * 1000)::float8) AS ms
       FROM purchases WHERE confirmed_at IS NOT NULL AND approved_at IS NOT NULL AND submitted_at IS NOT NULL`,
    );
    const CountSchema = z.object({
      state: PurchaseStateSchema,
      failure_code: z.string().nullable(),
      handoff_reason: z.string().nullable(),
      submitted: z.boolean(),
      n: z.number().int(),
    });
    return {
      states: states.map((row) => {
        const { state, failure_code, handoff_reason, submitted, n } = CountSchema.parse(row);
        return { state, failureCode: failure_code, handoffReason: handoff_reason, submitted, count: n };
      }),
      medianApprovalToConfirmedMs: z.object({ ms: NumericSchema.nullable() }).parse(median).ms,
    };
  }
}

async function lockIfUnchanged(sql: Sql, seen: PurchaseRow): Promise<PurchaseRow | null> {
  const [row] = await sql.query(`SELECT ${ROW_COLUMNS} FROM purchases WHERE id = $1 AND state = $2 AND version = $3 FOR UPDATE`, [
    seen.purchase.id,
    seen.purchase.state,
    seen.version,
  ]);
  return row === undefined ? null : RowSchema.parse(row);
}

async function sumApproved(sql: Sql, currency: string, since: string): Promise<number> {
  const [row] = await sql.query(
    `SELECT coalesce(sum(approved_total), 0)::text AS spent FROM purchases
     WHERE approved_at > $1::timestamptz AND body::json->'approval'->>'currency' = $2 AND state IN (${placeholders(COUNTED_STATES.length, 3)})`,
    [since, currency, ...COUNTED_STATES],
  );
  return z.object({ spent: NumericSchema }).parse(row).spent;
}

async function writeEvents(sql: Sql, events: AuditEvent[]): Promise<void> {
  for (const event of events) {
    await sql.query("INSERT INTO audit_events (purchase_id, seq, at, actor, type, data, prev_hash, hash) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [
      event.purchaseId,
      event.seq,
      event.at,
      event.actor,
      event.type,
      JSON.stringify(event.data),
      event.prevHash,
      event.hash,
    ]);
  }
}

/** Runs inside the transaction that locked `current`. */
async function writeChange(sql: Sql, current: PurchaseRow, change: Change, at: string): Promise<PurchaseRow> {
  const from = current.purchase.state;
  const purchase = PurchaseSchema.parse(nextPurchase(current.purchase, change, at));
  const events: NewEvent[] = [
    ...(change.to === undefined ? [] : [{ actor: change.actor ?? "system", type: `state.${change.to}`, data: { ...change.data, from } }]),
    ...(change.events ?? []),
  ];
  // The same row update without an event would be invisible to the audit log.
  if (events.length === 0) throw new Error("a change needs an audit event");

  const chained = chainEvents(purchase.id, current.auditHead, at, events);
  const head = chained.at(-1) ?? current.auditHead;
  const spendId = change.spendId ?? current.spendId;
  const endsWithoutOrder = change.to === "failed" || change.to === "abandoned";
  const releaseDue = spendId !== null && (change.releaseSpend ?? (endsWithoutOrder || current.spendReleaseDue));
  const routeState = change.routeState === undefined ? current.routeState : storableRouteState(change.routeState);

  const rows = await sql.query(
    `UPDATE purchases SET
       state = $2, version = version + 1, body = $3, route = $4, route_state = $5, spend_id = $6, spend_release_due = $7,
       failure_code = $8, handoff_reason = $9, quote_expires_at = $10::timestamptz, approved_total = $11,
       approved_at = $12::timestamptz, submitted_at = $13::timestamptz, confirmed_at = $14::timestamptz,
       settled_at = $15::timestamptz, audit_seq = $16, audit_head = $17
     WHERE id = $1 AND version = $18
     RETURNING ${ROW_COLUMNS}`,
    [
      purchase.id,
      purchase.state,
      JSON.stringify(purchase),
      change.route ?? current.route,
      routeState === null ? null : JSON.stringify(routeState),
      spendId,
      releaseDue,
      purchase.failure?.code ?? null,
      purchase.handoff?.reason ?? null,
      purchase.quote?.expiresAt ?? null,
      purchase.approval?.total ?? null,
      purchase.approval?.approvedAt ?? null,
      purchase.submittedAt,
      change.to === "confirmed" ? at : current.confirmedAt,
      purchase.settledAt,
      head.seq,
      head.hash,
      current.version,
    ],
  );
  if (rows.length !== 1) throw new Error("the locked purchase row changed underneath its transaction");
  await writeEvents(sql, chained);
  return RowSchema.parse(rows[0]);
}

export async function openStore(driver: Driver): Promise<Store> {
  try {
    await driver.transaction(async (sql) => {
      // CREATE ... IF NOT EXISTS still collides when two processes run it at the same moment.
      await sql.query("SELECT pg_advisory_xact_lock($1::int, $2::int)::text AS locked", [LOCK_SPACE, LOCK_SCHEMA]);
      for (const statement of schemaStatements()) await sql.query(statement);
    });
  } catch (error) {
    await driver.close();
    throw error;
  }
  return new SqlStore(driver);
}

/** Top-level statements end with a semicolon at the end of a line; the function body is indented. */
function schemaStatements(): string[] {
  return SCHEMA.split(/;\n(?=CREATE|$)/)
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");
}

/** In memory without `dataDir`. PGlite runs without fsync: commits survive a process crash, not a power cut. */
export async function openPgliteStore(options: { dataDir?: string } = {}): Promise<Store> {
  const { dataDir } = options;
  if (dataDir !== undefined && !dataDir.includes("://")) await mkdir(dirname(dataDir), { recursive: true, mode: 0o700 });
  return openStore(pgliteDriver(await PGlite.create(dataDir === undefined ? {} : { dataDir })));
}

export function pgliteDriver(db: PGlite): Driver {
  return {
    query: async (text, params = []) => (await db.query<unknown>(text, params)).rows,
    transaction: (work) => db.transaction((tx) => work({ query: async (text, params = []) => (await tx.query<unknown>(text, params)).rows })),
    close: () => db.close(),
  };
}

export async function openPostgresStore(options: { connectionString: string }): Promise<Store> {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 15_000,
  });
  // An idle connection that drops emits "error" on the pool, and an unhandled one would end the process.
  pool.on("error", (error) => console.error(`[browsernet/core] idle Postgres connection failed: ${error.name}`));
  return openStore({
    query: async (text, params = []) => (await pool.query<Record<string, unknown>>(text, params)).rows,
    transaction: async (work) => {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        const result = await work({ query: async (text, params = []) => (await client.query<Record<string, unknown>>(text, params)).rows });
        const commit = await client.query("COMMIT");
        // Postgres answers COMMIT of an aborted transaction with ROLLBACK instead of an error.
        if (commit.command !== "COMMIT") throw new Error("Postgres rolled the transaction back");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch((rollbackError: unknown) => {
          broken = rollbackError instanceof Error ? rollbackError : new Error("rollback failed");
        });
        throw error;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  });
}
