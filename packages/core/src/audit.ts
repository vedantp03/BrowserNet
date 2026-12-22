import { quoteHash, sha256Canonical, type AuditEvent, type Purchase } from "@browsernet/contracts";
import { assertNoCardNumbers, maskCardNumbers } from "./text.ts";

/** `prevHash` of the first event of every purchase. */
export const CHAIN_START = "start";

export interface NewEvent {
  actor: AuditEvent["actor"];
  type: string;
  data?: Record<string, unknown>;
}

export interface ChainHead {
  seq: number;
  hash: string;
}

/** Drops undefined values and class instances, so that the hashed value is exactly what is read back. */
export function plainJson(value: Record<string, unknown>): Record<string, unknown> {
  const parsed: unknown = JSON.parse(JSON.stringify(value));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new TypeError("expected a JSON object");
  return { ...parsed };
}

function hashEvent(event: Omit<AuditEvent, "hash">): string {
  const { purchaseId, seq, at, actor, type, data, prevHash } = event;
  return sha256Canonical({ purchaseId, seq, at, actor, type, data, prevHash });
}

/** Links events onto a chain. Throws CardDataError before anything that looks like a card is stored. */
export function chainEvents(purchaseId: string, head: ChainHead, at: string, events: NewEvent[]): AuditEvent[] {
  let { seq, hash } = head;
  return events.map((event) => {
    const data = plainJson(event.data ?? {});
    assertNoCardNumbers(data, "audit data");
    assertNoCardNumbers(event.type, "an audit event type");
    seq += 1;
    const unsigned = { purchaseId, seq, at, actor: event.actor, type: event.type, data, prevHash: hash };
    hash = hashEvent(unsigned);
    return { ...unsigned, hash };
  });
}

/**
 * Recomputes the chain and compares it with the purchase row, so that edited, removed, reordered and
 * cut-off events show up, and so does a state, a quote, an approval or an order that was changed without one.
 */
export function verifyChain(purchase: Purchase, events: AuditEvent[], head: ChainHead): boolean {
  let previous: ChainHead = { seq: 0, hash: CHAIN_START };
  let lastState: string | null = null;
  for (const event of events) {
    if (event.purchaseId !== purchase.id || event.seq !== previous.seq + 1 || event.prevHash !== previous.hash) return false;
    if (hashEvent(event) !== event.hash) return false;
    if (event.type.startsWith("state.")) lastState = event.type.slice("state.".length);
    previous = { seq: event.seq, hash: event.hash };
  }
  return previous.seq === head.seq && previous.hash === head.hash && lastState === purchase.state && matchesEvents(purchase, events);
}

function matchesEvents({ quote, approval, order }: Purchase, events: AuditEvent[]): boolean {
  const last = (...types: string[]): Record<string, unknown> => events.findLast(({ type }) => types.includes(type))?.data ?? {};
  if (quote !== null && last("state.quoted")["quoteHash"] !== quoteHash(quote)) return false;
  if (approval !== null) {
    const { quoteHash: hash, total, currency } = last("state.approved");
    if (approval.quoteHash !== hash || approval.total !== total || approval.currency !== currency) return false;
  }
  if (order === null) return true;
  const { orderId, total } = last("state.confirmed", "state.cancelled");
  return maskCardNumbers(order.id) === orderId && order.total === total;
}
