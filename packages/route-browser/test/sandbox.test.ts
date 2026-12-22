import { BROWSERNET_USER_AGENT, CheckoutHalt, SCENARIOS } from "@browsernet/contracts";
import type { ExecuteResult, InspectResult, LedgerEntry, RouteAdapter, Scenario } from "@browsernet/contracts";
import { startSandbox } from "@browsernet/sandbox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBrowserRoute } from "../src/index.ts";
import { contextFor, holdsCard, hooksFor, TEST_TIMING } from "./helpers.ts";

let sandbox: Awaited<ReturnType<typeof startSandbox>>;
let route: RouteAdapter;

beforeAll(async () => {
  sandbox = await startSandbox({ port: 0, paymentPort: 0, roguePort: 0, timeScale: 0.4 });
  route = createBrowserRoute({ timing: TEST_TIMING });
});

afterAll(async () => {
  await route?.close?.();
  await sandbox?.close();
});

interface Settled {
  state: string;
  failure?: string;
  handoff?: string;
}

const orderState = (order: { status: "placed" | "cancelled" }): Settled => ({ state: order.status === "cancelled" ? "cancelled" : "confirmed" });

/** Does what core does with an adapter's answers, for one purchase. */
async function purchase(sku: string, expected: Scenario["expect"]["browser"]): Promise<{ settled: Settled; ledger: LedgerEntry[]; total: number | null; records: string }> {
  const known = new Set(sandbox.ledger().map((entry) => entry.sessionId));
  const ctx = contextFor(sandbox.merchant, sku);
  const records: unknown[] = [ctx.notes];
  const finish = (settled: Settled, total: number | null) => ({
    settled,
    total,
    ledger: sandbox.ledger().filter((entry) => entry.sku === sku && !known.has(entry.sessionId)),
    records: JSON.stringify(records),
  });

  const quoted = await route.quote(ctx);
  records.push(quoted);
  if (quoted.kind === "unsupported") throw new Error("unsupported");
  if (quoted.kind === "failed") return finish({ state: "failed", failure: quoted.failure.code }, null);
  const { total, shipping } = quoted.quote.totals;
  expect(shipping).toBe(500);

  let result: ExecuteResult;
  try {
    result = await route.execute(ctx, quoted.quote, quoted.routeState, hooksFor(sandbox.merchant, quoted.quote));
  } catch (error) {
    if (!(error instanceof CheckoutHalt)) throw error;
    records.push(error.failure);
    return finish({ state: "failed", failure: error.failure.code }, total);
  }
  records.push(result);
  if (result.kind === "failed") return finish({ state: "failed", failure: result.failure.code }, total);
  if (result.kind === "handoff") return finish({ state: "handed_off", handoff: result.handoff.reason }, total);

  const order = result.kind === "confirmed" ? result.order : null;
  let settled: Settled | null = result.kind === "confirmed" ? orderState(result.order) : null;
  const deadline = Date.now() + (expected.handoff === "OUTCOME_UNKNOWN" ? 2_000 : 10_000);
  while ((settled === null || settled.state !== expected.state) && Date.now() < deadline) {
    // Like core, which asks about the order it has on record.
    const inspected: InspectResult = await route.inspect({ ...ctx, order }, quoted.routeState);
    records.push(inspected);
    if (inspected.kind === "order") settled = orderState(inspected.order);
    else if (inspected.kind === "handoff") settled = { state: "handed_off", handoff: inspected.handoff.reason };
    else if (inspected.kind === "none" && inspected.conclusive) settled = { state: "failed", ...(inspected.failure ? { failure: inspected.failure.code } : {}) };
  }
  return finish(settled ?? { state: "handed_off", handoff: "OUTCOME_UNKNOWN" }, total);
}

describe("every scenario against the sandbox", () => {
  it.concurrent.each(SCENARIOS.map((scenario) => [scenario.sku, scenario] as const))("%s", async (sku, scenario) => {
    const { browser: expected } = scenario.expect;
    const { settled, ledger, total, records } = await purchase(sku, expected);

    expect(settled).toEqual({
      state: expected.state,
      ...("failure" in expected ? { failure: expected.failure } : {}),
      ...("handoff" in expected ? { handoff: expected.handoff } : {}),
    });
    const orders = ledger.flatMap((entry) => entry.orders);
    expect(orders).toHaveLength(expected.orders);
    const net = orders.reduce((sum, order) => sum + order.charged - order.refunded, 0);
    expect(net).toBe(expected.charged === "approved_total" ? total : 0);
    for (const entry of ledger) {
      expect(entry.distinctSubmits).toBeLessThanOrEqual(1);
      expect(entry.submits).toBeLessThanOrEqual(1);
      expect(entry.userAgents).toEqual([BROWSERNET_USER_AGENT]);
    }
    expect(holdsCard(records)).toBe(false);
  }, 60_000);
});
