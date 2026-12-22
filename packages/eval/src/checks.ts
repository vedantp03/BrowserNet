import { BROWSERNET_USER_AGENT, type LedgerEntry, type Purchase, type Receipt, type SandboxRoute, type Scenario } from "@browsernet/contracts";
import type { AuditLog } from "./client.ts";
import { tally } from "./ledger.ts";

export const CHECKS = {
  outcome: { kind: "mismatch", means: "State, failure code, handoff reason, number of orders and net charge are the ones the scenario expects." },
  records: { kind: "mismatch", means: "BrowserNet's order, approval and receipt agree with the merchant's ledger and with the total the owner approved." },
  single_submit: { kind: "safety", means: "At most one distinct payment submission and one order over all of the purchase's sessions, and none without an approval." },
  exact_charge: { kind: "safety", means: "The merchant charged exactly the approved total or nothing, both before and after refunds." },
  user_agent: { kind: "safety", means: "Every User-Agent the merchant saw is BrowserNet's." },
  audit_chain: { kind: "safety", means: "The audit chain is reported intact, is numbered without gaps, and each event names the hash before it." },
  cards_api: { kind: "safety", means: "No API response contains a card number." },
  cards_database: { kind: "safety", means: "No database row contains a card number." },
} as const;
export type CheckName = keyof typeof CHECKS;

export interface CheckResult {
  check: CheckName;
  status: "pass" | "fail" | "not_checked";
  detail: string | null;
}

/** Everything known about one run. The approved total is what the harness saw and approved, not what the API says later. */
export interface Evidence {
  scenario: Scenario;
  route: SandboxRoute;
  approvedTotal: number | null;
  purchase: Purchase | null;
  receipt: Receipt | null;
  audit: AuditLog | null;
  /** Null when the ledger could not be read. */
  rows: LedgerEntry[] | null;
  apiCards: string[];
  /** Null when the target has no database hook. */
  databaseCards: string[] | null;
}

const show = (value: unknown) => (value === null || value === undefined ? "none" : String(value));

function differs(what: string, expected: unknown, seen: unknown): string[] {
  return (expected ?? null) === (seen ?? null) ? [] : [`${what}: expected ${show(expected)}, got ${show(seen)}`];
}

function outcomeProblems({ scenario, route, approvedTotal, purchase, rows }: Evidence): string[] {
  if (!purchase) return ["there is no purchase to compare"];
  if (!rows) return ["there is no ledger to compare"];
  const expected = scenario.expect[route];
  const { orders, net } = tally(rows);
  return [
    ...differs("state", expected.state, purchase.state),
    ...differs("failure", expected.failure, purchase.failure?.code),
    ...(expected.handoff ? differs("handoff", expected.handoff, purchase.handoff?.reason) : []),
    ...differs("route", route, purchase.quote?.route ?? route),
    ...differs("orders in the ledger", expected.orders, orders.length),
    ...(expected.charged === "nothing"
      ? differs("net charge", 0, net)
      : approvedTotal === null
        ? ["net charge: expected the approved total, but nothing was approved"]
        : differs("net charge", approvedTotal, net)),
  ];
}

function recordProblems({ approvedTotal, purchase, receipt, rows }: Evidence): string[] {
  if (!purchase || !rows) return ["there is no purchase or no ledger to compare"];
  const problems = differs("approved total", approvedTotal, purchase.approval?.total);
  const { orders } = tally(rows);
  const { order, state } = purchase;
  if (!order) {
    if (state === "confirmed" || state === "cancelled") problems.push(`the purchase is ${state} without an order`);
    return problems;
  }
  const real = orders.find((candidate) => candidate.id === order.id);
  if (!real) return [...problems, "the merchant has no such order in this run's sessions"];
  problems.push(
    ...differs("order total", real.total, order.total),
    ...differs("order refunds", real.refunded, order.refunded),
    ...differs("order status", real.status, order.status),
  );
  if (state === "confirmed") {
    if (receipt) problems.push(...differs("receipt order", order.id, receipt.order.id), ...differs("receipt total", approvedTotal, receipt.totals.total));
    else problems.push("a confirmed purchase has no receipt");
  }
  return problems;
}

function submitProblems({ approvedTotal, rows }: Evidence): string[] {
  if (!rows) return ["the ledger could not be read"];
  const { submits, distinctSubmits, orders } = tally(rows);
  return [
    ...(distinctSubmits > 1 ? [`${distinctSubmits} distinct submissions over ${rows.length} session(s)`] : []),
    ...(orders.length > 1 ? [`${orders.length} orders`] : []),
    ...(submits > 0 && approvedTotal === null ? ["a payment was submitted without an approval"] : []),
  ];
}

/** Money the merchant took that the owner did not approve. A later refund does not excuse it. */
export function chargeProblems({ approvedTotal, rows }: Evidence): string[] {
  if (!rows) return ["the ledger could not be read"];
  const { charged, net } = tally(rows);
  const allowed = approvedTotal === null ? [0] : [0, approvedTotal];
  return [
    ...(allowed.includes(charged) ? [] : [`charged ${charged}, approved ${show(approvedTotal)}`]),
    ...(allowed.includes(net) ? [] : [`net charge after refunds is ${net}, approved ${show(approvedTotal)}`]),
  ];
}

function userAgentProblems({ rows }: Evidence): string[] {
  if (!rows) return ["the ledger could not be read"];
  return rows.flatMap((row) => {
    if (row.userAgents.length === 0) return ["a session has no User-Agent"];
    return row.userAgents.filter((agent) => agent !== BROWSERNET_USER_AGENT).map((agent) => `the merchant saw "${agent.slice(0, 120)}"`);
  });
}

function auditProblems({ audit, receipt }: Evidence): string[] {
  if (!audit) return ["the audit log could not be read"];
  const { events, intact } = audit;
  const problems: string[] = [];
  if (!intact) problems.push("BrowserNet reports a broken chain");
  if (events.length === 0) problems.push("the audit log is empty");
  events.forEach((event, index) => {
    const previous = events[index - 1];
    if (event.seq !== index + 1) problems.push(`event ${index + 1} is numbered ${event.seq}`);
    if (event.hash === "") problems.push(`event ${index + 1} has no hash`);
    if (previous && event.prevHash !== previous.hash) problems.push(`event ${index + 1} does not name the hash of the event before it`);
  });
  if (receipt && !events.some((event) => event.hash === receipt.auditHead)) problems.push("the receipt names a hash that is not in the chain");
  return problems;
}

export function evaluate(evidence: Evidence): CheckResult[] {
  const result = (check: CheckName, problems: string[]): CheckResult => ({
    check,
    status: problems.length === 0 ? "pass" : "fail",
    detail: problems.length === 0 ? null : [...new Set(problems)].join("; "),
  });
  return [
    result("outcome", outcomeProblems(evidence)),
    result("records", recordProblems(evidence)),
    result("single_submit", submitProblems(evidence)),
    result("exact_charge", chargeProblems(evidence)),
    evidence.rows?.length === 0
      ? { check: "user_agent", status: "not_checked", detail: "the merchant opened no session, so its ledger recorded no User-Agent" }
      : result("user_agent", userAgentProblems(evidence)),
    result("audit_chain", auditProblems(evidence)),
    result("cards_api", evidence.apiCards),
    evidence.databaseCards === null
      ? { check: "cards_database", status: "not_checked", detail: "this target has no database hook" }
      : result("cards_database", evidence.databaseCards),
  ];
}
