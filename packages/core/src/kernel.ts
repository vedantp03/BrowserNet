import type { Buyer, Merchant, Purchase, PurchaseState, RouteAdapter, RouteContext, RouteKind, WalletAdapter } from "@browsernet/contracts";
import { sleep } from "./async.ts";
import { plainJson, type NewEvent } from "./audit.ts";
import type { OwnerPolicy } from "./policy.ts";
import { StoreClosedError, type Change, type PurchaseRow, type Store } from "./store.ts";
import { assertNoCardNumbers, CardDataError, cleanText, describeError } from "./text.ts";
import type { Timing } from "./timing.ts";

export interface KernelDeps {
  store: Store;
  merchants: Merchant[];
  routes: Partial<Record<RouteKind, RouteAdapter>>;
  wallet: WalletAdapter;
  owner: { id: string; buyer: Buyer };
  policy: OwnerPolicy;
  timing: Timing;
  clock: () => Date;
  /** Aborts when the service stops. */
  stopping: () => AbortSignal;
  /** Has the service look at a purchase again. */
  wake: (id: string) => void;
}

/** Decides from the current row what happens next. Null leaves the row alone. Must have no side effects. */
export type Decide = (row: PurchaseRow) => Change | null;

export interface Advanced {
  row: PurchaseRow;
  /** False when `decide` declined, which is how losing a race looks. */
  changed: boolean;
}

/** What the quote, pay and reconcile steps share. */
export interface Kernel extends Omit<KernelDeps, "merchants"> {
  merchants: Map<string, Merchant>;
  /** Adapter calls that core gave up on but that are still running, by purchase. */
  runaways: Set<string>;
  now(): string;
  advance(id: string, decide: Decide): Promise<Advanced>;
  /** `advance`, retried through database outages. For outcomes that must not be lost. */
  persist(id: string, decide: Decide): Promise<Advanced>;
  /** Notes that the merchant has just repeated what is on record. Never fails the caller. */
  checked(id: string): Promise<void>;
  /** Appends audit events without ever failing the caller. */
  record(id: string, events: NewEvent[]): Promise<void>;
  report(context: string, error: unknown): void;
  subscribe(id: string, listener: () => void): () => void;
  /** Wakes everyone who subscribed to the purchase. */
  changed(id: string): void;
  context(purchase: Purchase, merchant: Merchant, signal: AbortSignal, notes: Notes): RouteContext;
  route(row: PurchaseRow): { merchant: Merchant; adapter: RouteAdapter } | null;
}

export interface Notes {
  note(type: string, data?: Record<string, unknown>): void;
  /** Resolves when everything noted so far is stored. */
  flush(): Promise<void>;
  /** Ignores later notes, which can only come from a call that core has given up on. */
  close(): void;
}

const MAX_NOTES = 300;
const MAX_NOTE_LENGTH = 4_000;
const RETRY_FIRST_MS = 50;
const RETRY_MAX_MS = 5_000;
const RETRIES_WHILE_STOPPING = 3;

export function createKernel(deps: KernelDeps): Kernel {
  const { store } = deps;
  const listeners = new Map<string, Set<() => void>>();
  const now = (): string => deps.clock().toISOString();

  const changed = (id: string): void => {
    for (const listener of listeners.get(id) ?? []) listener();
  };

  const report = (context: string, error: unknown): void => {
    if (error instanceof StoreClosedError || store.closed) return;
    const { error: name, detail } = describeError(error, false);
    console.error(`[browsernet/core] ${context}: ${name}${detail ? `: ${detail}` : ""}`);
  };

  const advance = async (id: string, decide: Decide): Promise<Advanced> => {
    for (;;) {
      const row = await store.get(id);
      if (row === null) throw new Error("the purchase does not exist");
      const change = decide(row);
      if (change === null) return { row, changed: false };
      const next = await store.apply(row, change, now());
      if (next === null) continue;
      changed(id);
      return { row: next, changed: true };
    }
  };

  const persist = async (id: string, decide: Decide): Promise<Advanced> => {
    let delay = RETRY_FIRST_MS;
    for (let attempt = 1; ; attempt++) {
      try {
        return await advance(id, decide);
      } catch (error) {
        const stopping = deps.stopping().aborted;
        if (store.closed || error instanceof CardDataError || (stopping && attempt >= RETRIES_WHILE_STOPPING)) throw error;
        report("could not record an outcome, trying again", error);
        await sleep(delay, stopping ? undefined : deps.stopping());
        delay = Math.min(delay * 2, RETRY_MAX_MS);
      }
    }
  };

  const record = async (id: string, events: NewEvent[]): Promise<void> => {
    try {
      await store.append(id, events, now());
    } catch (error) {
      report("could not record an audit event", error);
    }
  };

  const checked = async (id: string): Promise<void> => {
    try {
      await store.markChecked(id, now());
    } catch (error) {
      report("could not record a look at an order", error);
    }
  };

  return {
    ...deps,
    checked,
    merchants: new Map(deps.merchants.map((merchant) => [merchant.id, merchant])),
    runaways: new Set(),
    now,
    advance,
    persist,
    record,
    report,
    changed,
    subscribe(id, listener) {
      const forPurchase = listeners.get(id) ?? new Set();
      listeners.set(id, forPurchase.add(listener));
      return () => {
        forPurchase.delete(listener);
        if (forPurchase.size === 0) listeners.delete(id);
      };
    },
    context: (purchase, merchant, signal, notes) => ({
      purchaseId: purchase.id,
      merchant: structuredClone(merchant),
      request: structuredClone(purchase.request),
      buyer: structuredClone(deps.owner.buyer),
      order: structuredClone(purchase.order),
      signal,
      note: notes.note,
    }),
    route(row) {
      const merchant = deps.merchants.find((candidate) => candidate.id === row.purchase.request.merchantId);
      const adapter = row.route === null ? undefined : deps.routes[row.route];
      return merchant && adapter ? { merchant, adapter } : null;
    },
  };
}

/** Bounds and cleans adapter-written data. Data that holds a card number is dropped whole and reported. */
function noteEvent(type: string, data: Record<string, unknown>): NewEvent {
  // Always prefixed, so that no adapter can write an event that reads like one of core's own.
  const name = `route.${cleanText(type, 60).replace(/[^A-Za-z0-9._-]+/g, "_") || "note"}`;
  try {
    const plain = plainJson(data);
    assertNoCardNumbers(plain, "a route note");
    const cleaned = plainJson(JSON.parse(JSON.stringify(plain), (_key, value: unknown) => (typeof value === "string" ? cleanText(value, 500) : value)));
    if (JSON.stringify(cleaned).length > MAX_NOTE_LENGTH) return { actor: "system", type: name, data: { dropped: "too large" } };
    return { actor: "system", type: name, data: cleaned };
  } catch (error) {
    if (error instanceof CardDataError) return { actor: "system", type: "security.card_data_rejected", data: { source: name } };
    return { actor: "system", type: name, data: { dropped: "not JSON" } };
  }
}

export function createNotes(kernel: Pick<Kernel, "record">, id: string): Notes {
  let tail = Promise.resolve();
  let count = 0;
  let open = true;
  return {
    note(type, data = {}) {
      if (!open || count > MAX_NOTES) return;
      count += 1;
      const event: NewEvent = count > MAX_NOTES ? { actor: "system", type: "route.notes_truncated" } : noteEvent(String(type), data);
      tail = tail.then(() => kernel.record(id, [event]));
    },
    flush: () => tail,
    close() {
      open = false;
    },
  };
}

export function isIn(row: PurchaseRow, ...states: PurchaseState[]): boolean {
  return states.includes(row.purchase.state);
}
