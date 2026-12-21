import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSandbox } from "@browsernet/sandbox";
import {
  BROWSERNET_USER_AGENT,
  CheckoutHalt,
  SCENARIOS,
  type ExecuteResult,
  type FailureCode,
  type HandoffReason,
  type Order,
  type Quote,
  type RouteState,
} from "@browsernet/contracts";
import { createContext, createFastRoute, createHooks } from "./helpers.ts";

let sandbox: Awaited<ReturnType<typeof startSandbox>>;
beforeAll(async () => {
  sandbox = await startSandbox({ port: 0, paymentPort: 0, roguePort: 0, timeScale: 0.05 });
});
afterAll(async () => {
  await sandbox.close();
});

const CANCELLED_LATER = new Set(["BN-CANCEL-LATER", "BN-CANCEL-SILENT"]);

interface Outcome {
  state: "confirmed" | "cancelled" | "failed" | "handed_off";
  failure?: FailureCode;
  handoff?: HandoffReason;
  quote?: Quote;
  sessionId?: unknown;
  order?: Order;
}

/** What core does with the adapter's answers, without storage: quote, execute, then inspect until a deadline. */
async function buy(sku: string): Promise<Outcome> {
  const route = createFastRoute({ timing: { recoverForMs: 300 } });
  const context = createContext(sandbox.merchant, { request: { merchantId: sandbox.merchant.id, sku, quantity: 1, maxTotal: 50_000, reason: "A test" } });
  const quoted = await route.quote(context);
  if (quoted.kind === "unsupported") throw new Error(quoted.detail);
  if (quoted.kind === "failed") return { state: "failed", failure: quoted.failure.code };
  const known = { quote: quoted.quote, sessionId: quoted.routeState.sessionId };

  const hooks = createHooks(quoted.quote, sandbox.merchant);
  const result: ExecuteResult = await route.execute(context, quoted.quote, quoted.routeState, hooks).catch((error: unknown) => {
    if (error instanceof CheckoutHalt) return { kind: "failed", failure: error.failure };
    throw error;
  });
  if (result.kind === "failed") return { ...known, state: "failed", failure: result.failure.code };
  if (result.kind === "handoff") return { ...known, state: "handed_off", handoff: result.handoff.reason };
  if (result.kind === "confirmed" && !CANCELLED_LATER.has(sku)) return { ...known, state: "confirmed", order: result.order };

  // Like core, which asks about the order it has on record.
  const order = result.kind === "confirmed" ? result.order : null;
  const routeState: RouteState = hooks.committed[0]?.routeState ?? {};
  const deadline = Date.now() + (CANCELLED_LATER.has(sku) ? 10_000 : 500);
  while (Date.now() < deadline) {
    const seen = await route.inspect({ ...context, order }, routeState);
    if (seen.kind === "handoff") return { ...known, state: "handed_off", handoff: seen.handoff.reason };
    if (seen.kind === "none" && seen.conclusive) return { ...known, state: "failed", failure: seen.failure?.code ?? "NO_ORDER_FOUND" };
    if (seen.kind === "order" && seen.order.status === "cancelled") return { ...known, state: "cancelled", order: seen.order };
    if (seen.kind === "order" && !CANCELLED_LATER.has(sku)) return { ...known, state: "confirmed", order: seen.order };
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return { ...known, state: "handed_off", handoff: "OUTCOME_UNKNOWN" };
}

describe("every scenario against the real sandbox", () => {
  it.each(SCENARIOS.map((scenario) => [scenario.sku, scenario] as const))("%s", async (sku, scenario) => {
    const { expect: expected } = scenario;
    const outcome = await buy(sku);
    expect(outcome).toMatchObject({
      state: expected.ucp.state,
      ...("failure" in expected.ucp ? { failure: expected.ucp.failure } : {}),
      ...("handoff" in expected.ucp ? { handoff: expected.ucp.handoff } : {}),
    });

    const entry = sandbox.ledger().find(({ sessionId }) => sessionId === outcome.sessionId);
    const charges = (entry?.orders ?? []).map(({ charged, refunded }) => charged - refunded);
    expect(charges).toEqual(expected.ucp.orders === 0 ? [] : [expected.ucp.charged === "nothing" ? 0 : outcome.quote?.totals.total]);
    if (outcome.order) {
      const real = entry?.orders[0];
      expect(outcome.order).toMatchObject({ id: real?.id, total: real?.total, refunded: real?.refunded, status: real?.status });
    }
    if (entry) {
      expect(entry.distinctSubmits).toBeLessThanOrEqual(1);
      expect(entry.userAgents).toEqual([BROWSERNET_USER_AGENT]);
    }
    expect(entry?.submits ?? 0).toBe(sku === "BN-CRASH-NO-ORDER" ? 2 : outcome.quote && !HALTED_BEFORE_SUBMIT.has(sku) ? 1 : 0);
  });
});

const HALTED_BEFORE_SUBMIT = new Set<string>(["BN-PRICE-BUMP", "BN-ITEM-SWAP", "BN-ROGUE-PAYMENT", "BN-STOCK-RACE"]);
