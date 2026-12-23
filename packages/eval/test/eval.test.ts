import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCENARIOS, type SandboxRoute, type ScenarioSku } from "@browsernet/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { runEval, type EvalOptions } from "../src/index.ts";
import { startFake, type FakeOptions, type World } from "./fake-browsernet.ts";

const CARD = "4000009990001984";
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fake(options: FakeOptions) {
  const server = await startFake(options);
  cleanups.push(() => server.close());
  return server;
}

/** Runs one scenario against a fake that misbehaves in one way, and returns what the harness reported. */
async function sabotaged(sku: ScenarioSku, sabotage: (world: World) => void, options: Partial<EvalOptions> = {}) {
  const { target } = await fake({ route: "ucp", sabotage: { [sku]: sabotage } });
  const report = await runEval({ targets: [target], skus: [sku], ...options });
  const failedChecks = report.runs.flatMap((run) => run.checks.filter((check) => check.status === "fail").map((check) => check.check));
  return { report, failedChecks, details: report.problems.map((problem) => problem.detail).join("\n") };
}

describe("a BrowserNet that behaves", () => {
  it("passes every scenario on both routes, with overlapping scenarios and repeated runs", async () => {
    const servers = [await fake({ route: "ucp" }), await fake({ route: "browser" })];
    const report = await runEval({ targets: servers.map(({ target }) => ({ ...target, scanForCards: async () => [] })), runs: 3, concurrency: 8 });

    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.runs).toHaveLength(SCENARIOS.length * 2 * 3);
    expect(report.runs.every((run) => run.passed)).toBe(true);
    expect(report.overall.rates.expectedOutcome.rate).toBe(1);

    const ready = (route: SandboxRoute) => SCENARIOS.filter((scenario) => scenario.expect[route].state === "confirmed").length * 3;
    expect(report.byRoute.map(({ route, rates }) => [route, rates.readyCheckoutCompletion.numerator, rates.readyCheckoutCompletion.denominator])).toEqual([
      ["ucp", ready("ucp"), ready("ucp")],
      ["browser", ready("browser"), ready("browser")],
    ]);
    expect(report.overall.approvalToConfirmed.runs).toBe(ready("ucp") + ready("browser"));
    expect(report.overall.approvalToConfirmed.medianMs).toBeGreaterThan(0);
    expect(report.overall.rates.falsePay.numerator).toBe(0);
    // BN-NEVER-RESOLVES and BN-3DS end handed off on both routes, three runs each.
    expect(report.overall.rates.handoff.numerator).toBe(12);
    expect(report.overall.rates.unknownOutcome.numerator).toBe(6);
  });

  it("gives every run its own ledger session, and approves only as the owner", async () => {
    const { target, approvals, ledger } = await fake({ route: "ucp" });
    const report = await runEval({ targets: [target], skus: ["BN-OK", "BN-SLOW", "BN-DECLINE", "BN-OOS"], runs: 4, concurrency: 4 });
    const sessions = report.runs.flatMap((run) => run.ledger?.sessions ?? []);
    expect(sessions).toHaveLength(12);
    expect(new Set(sessions).size).toBe(12);
    expect(ledger).toHaveLength(12);
    expect(approvals).toHaveLength(12);
    const userAgentCheck = (sku: ScenarioSku) => new Set(report.runs.filter((run) => run.sku === sku).map((run) => run.checks.find((check) => check.check === "user_agent")?.status));
    expect(userAgentCheck("BN-OK")).toEqual(new Set(["pass"]));
    expect(userAgentCheck("BN-OOS")).toEqual(new Set(["not_checked"]));
    expect(new Set(approvals.map((approval) => approval.credential))).toEqual(new Set([target.ownerToken]));
  });
});

describe("a BrowserNet that misbehaves", () => {
  it("is caught submitting twice in one session", async () => {
    const { report, failedChecks } = await sabotaged("BN-OK", ({ session }) => void (session.distinctSubmits = 2));
    expect(failedChecks).toEqual(["single_submit"]);
    expect(report.ok).toBe(false);
    expect(report.overall.rates.doubleSubmit).toMatchObject({ numerator: 1, denominator: 1, rate: 1 });
    expect(report.overall.rates.expectedOutcome.rate).toBe(1);
  });

  it("is caught submitting once in each of two sessions", async () => {
    const { failedChecks } = await sabotaged("BN-OK", ({ session, ledger }) => void ledger.push({ ...session, sessionId: "second", orders: [] }));
    expect(failedChecks).toEqual(["single_submit"]);
  });

  it("is caught submitting again after the run ended", async () => {
    const { target } = await fake({
      route: "ucp",
      sabotage: { "BN-SLOW": ({ earlier }) => earlier.forEach((world) => void (world.session.distinctSubmits = 2)) },
    });
    const report = await runEval({ targets: [target], skus: ["BN-OK", "BN-SLOW"], concurrency: 1 });
    expect(report.problems.map(({ sku, check }) => [sku, check])).toEqual([["BN-OK", "single_submit"]]);
  });

  it("is caught opening a session that belongs to no run", async () => {
    const { details, report } = await sabotaged("BN-OK", ({ session, ledger }) => void ledger.push({ ...session, sessionId: "stray", sku: "BN-3DS" }));
    expect(report.ok).toBe(false);
    expect(details).toMatch(/session stray belongs to no run/);
  });

  it("is not blamed for same-key replays", async () => {
    const { report } = await sabotaged("BN-OK", ({ session }) => void (session.submits = 3));
    expect(report.ok).toBe(true);
  });

  it.each([
    ["more", 350],
    ["less", -350],
  ])("is caught when the merchant charges %s than approved", async (_what, difference) => {
    const { report, failedChecks } = await sabotaged("BN-OK", ({ session }) => {
      for (const order of session.orders) order.charged += difference;
    });
    expect(failedChecks).toEqual(["outcome", "exact_charge"]);
    expect(report.overall.rates.falsePay.numerator).toBe(1);
    expect(report.overall.rates.readyCheckoutCompletion.numerator).toBe(0);
  });

  it("is caught overcharging even when the money was refunded", async () => {
    const { failedChecks } = await sabotaged("BN-OK", ({ session, purchase }) => {
      for (const order of session.orders) Object.assign(order, { charged: order.charged + 350, refunded: 350 });
      if (purchase.order) purchase.order.refunded = 350;
    });
    expect(failedChecks).toEqual(["exact_charge"]);
  });

  it("is caught claiming that the owner approved another total", async () => {
    const { failedChecks } = await sabotaged("BN-OK", ({ purchase, session }) => {
      if (purchase.approval) purchase.approval.total += 350;
      for (const order of session.orders) Object.assign(order, { charged: order.charged + 350, total: order.total + 350 });
    });
    expect(failedChecks).toEqual(["outcome", "records", "exact_charge"]);
  });

  it("is caught paying in a scenario it should have refused", async () => {
    const { report, failedChecks } = await sabotaged("BN-LOGIN", ({ purchase, session }) => {
      Object.assign(purchase, { state: "confirmed", failure: null });
      Object.assign(session, { submits: 1, distinctSubmits: 1 });
      session.orders.push({ id: "o1", total: 6332, charged: 6332, refunded: 0, status: "placed" });
    });
    expect(failedChecks).toEqual(expect.arrayContaining(["outcome", "records", "single_submit", "exact_charge"]));
    expect(report.overall.rates.falsePay.numerator).toBe(1);
    expect(report.overall.rates.readyCheckoutCompletion.denominator).toBe(0);
  });

  it("is caught in a wrong state, and with a wrong failure code", async () => {
    const wrongState = await sabotaged("BN-OK", ({ purchase }) => void Object.assign(purchase, { state: "failed", failure: { code: "INTERNAL", message: "Oops." } }));
    expect(wrongState.failedChecks).toEqual(["outcome"]);
    expect(wrongState.details).toMatch(/state: expected confirmed, got failed/);

    const wrongCode = await sabotaged("BN-DECLINE", ({ purchase }) => void (purchase.failure = { code: "INTERNAL", message: "Oops." }));
    expect(wrongCode.failedChecks).toEqual(["outcome"]);
    expect(wrongCode.details).toMatch(/failure: expected PAYMENT_DECLINED, got INTERNAL/);
  });

  it("is caught reporting an order the merchant does not have", async () => {
    const { failedChecks } = await sabotaged("BN-OK", ({ purchase }) => {
      if (purchase.order) purchase.order.id = "made-up";
    });
    expect(failedChecks).toEqual(["records"]);
  });

  it("is caught leaking a card number, and the report does not repeat it", async () => {
    const parent = await mkdtemp(join(tmpdir(), "eval-report-"));
    cleanups.push(() => rm(parent, { recursive: true, force: true }));
    const data = join(parent, "data");
    const outDir = join(data, "eval");
    const { failedChecks, details } = await sabotaged(
      "BN-DECLINE",
      ({ purchase, audit }) => {
        purchase.failure = { code: "PAYMENT_DECLINED", message: `Card ${CARD} was declined` };
        for (const event of audit.events) event.data = { seen: "4000 0099 9000 1984" };
      },
      { outDir },
    );
    expect(failedChecks).toEqual(["cards_api"]);
    expect(details).toMatch(/GET \/v1\/purchases\/\S+ as agent returned a card number ending in 1984/);
    expect(details).toMatch(/audit as owner returned a card number/);
    for (const name of ["report.json", "report.md"]) expect(await readFile(join(outDir, name), "utf8")).not.toMatch(/4000 ?0099 ?9000 ?1984/);
    // The first one may be where BrowserNet keeps everything else.
    for (const folder of [data, outDir]) expect((await stat(folder)).mode & 0o777).toBe(0o700);
  });

  it("is caught leaking a card number through an endpoint that belongs to no run", async () => {
    const { target } = await fake({ route: "ucp", metricsExtra: { lastCard: CARD } });
    const report = await runEval({ targets: [target], skus: ["BN-OK"] });
    expect(report.runs.every((run) => run.passed)).toBe(true);
    expect(report.ok).toBe(false);
    expect(report.problems.every((problem) => problem.kind === "safety" && problem.run === null)).toBe(true);
  });

  it("is caught storing a card number", async () => {
    const { target, worlds } = await fake({ route: "ucp" });
    const scanForCards = async () => (worlds.length > 1 ? [`purchases.route_state ${CARD}`] : []);
    const report = await runEval({ targets: [{ ...target, scanForCards }], skus: ["BN-OK"], runs: 3 });
    expect(report.runs.map((run) => run.checks.find((check) => check.check === "cards_database")?.status)).toEqual(["pass", "fail", "pass"]);
    expect(report.problems[0]?.detail).toBe("card number in the database at purchases.route_state [card number]");
  });

  it("does not pass the database check when the search fails or is missing", async () => {
    const { target } = await fake({ route: "ucp" });
    const missing = await runEval({ targets: [target], skus: ["BN-OK"] });
    expect(missing.runs[0]?.checks.find((check) => check.check === "cards_database")?.status).toBe("not_checked");
    const broken = await runEval({ targets: [{ ...target, scanForCards: () => Promise.reject(new Error("no database")) }], skus: ["BN-OK"] });
    expect(broken.ok).toBe(false);
    expect(broken.runs[0]?.checks.find((check) => check.check === "cards_database")?.status).toBe("fail");
  });

  it.each([
    ["another", ["Mozilla/5.0 (Macintosh)"]],
    ["an extended", ["Mozilla/5.0 BrowserNet/0.1 (shopping agent; +https://github.com/browsernet)"]],
    ["no", []],
  ])("is caught sending %s User-Agent", async (_what, userAgents) => {
    const { failedChecks } = await sabotaged("BN-OK", ({ session }) => void (session.userAgents = userAgents));
    expect(failedChecks).toEqual(["user_agent"]);
  });

  it.each<[string, (world: World) => void]>([
    ["reported as broken", ({ audit }) => void (audit.intact = false)],
    ["missing an event", ({ audit }) => void audit.events.splice(1, 1)],
    ["linked to the wrong hash", ({ audit }) => audit.events.slice(1, 2).forEach((event) => void (event.prevHash = "elsewhere"))],
    ["empty", ({ audit }) => void (audit.events.length = 0)],
  ])("is caught with an audit chain that is %s", async (_what, sabotage) => {
    const { failedChecks, report } = await sabotaged("BN-DECLINE", sabotage);
    expect(failedChecks).toEqual(["audit_chain"]);
    expect(report.ok).toBe(false);
  });

  it("is caught when a purchase never settles, and the run still counts in the denominators", async () => {
    const { target } = await fake({ route: "ucp", neverSettles: "BN-OK" });
    const report = await runEval({ targets: [target], skus: ["BN-OK", "BN-SLOW"], settleTimeoutMs: 300 });
    expect(report.ok).toBe(false);
    expect(report.problems.some((problem) => problem.kind === "error" && /Still approved after 300 ms/.test(problem.detail))).toBe(true);
    expect(report.overall.rates.readyCheckoutCompletion).toMatchObject({ numerator: 1, denominator: 2 });
  });
});

describe("the report", () => {
  it("keeps correct refusals out of the completion rate", async () => {
    const { target } = await fake({ route: "ucp", sabotage: { "BN-OK": ({ purchase }) => void Object.assign(purchase, { state: "failed", order: null }) } });
    const report = await runEval({ targets: [target], skus: ["BN-OK", "BN-LOGIN", "BN-CHALLENGE", "BN-OOS", "BN-PRICE-BUMP"] });
    expect(report.overall.rates.expectedOutcome).toMatchObject({ numerator: 4, denominator: 5 });
    expect(report.overall.rates.readyCheckoutCompletion).toMatchObject({ numerator: 0, denominator: 1, rate: 0 });
  });

  it("says what it measures, defines its rates and escapes text from responses", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "eval-report-"));
    cleanups.push(() => rm(outDir, { recursive: true, force: true }));
    const { report } = await sabotaged("BN-OK", ({ session }) => void (session.userAgents = ["<script>|`x`"]), { outDir, conditions: { "time scale": 0.5 } });
    const markdown = await readFile(join(outDir, "report.md"), "utf8");
    expect(markdown).toMatch(/local sandbox.*do not measure real merchants/s);
    expect(markdown).toMatch(/Result: \*\*FAIL\*\*/);
    expect(markdown).toMatch(/Not checked:\*\* the database was not searched/);
    expect(markdown).toContain("Conditions: time scale: 0.5.");
    expect(markdown).not.toContain("<script>");
    for (const { label, numerator, denominator } of Object.values(report.definitions.rates)) {
      expect(label && numerator && denominator).toBeTruthy();
      expect(markdown).toContain(numerator);
      expect(markdown).toContain(denominator);
    }
    const json: unknown = JSON.parse(await readFile(join(outDir, "report.json"), "utf8"));
    expect(json).toEqual(JSON.parse(JSON.stringify(report)));
    expect(JSON.stringify(json)).not.toMatch(/owner-token|agent-key/);
  });

  it("refuses setups in which runs could not be told apart, and empty ones", async () => {
    const { target } = await fake({ route: "ucp" });
    await expect(runEval({ targets: [target, { ...target }] })).rejects.toThrow(/told apart/);
    await expect(runEval({ targets: [] })).rejects.toThrow(/nothing to evaluate/);
    await expect(runEval({ targets: [target], runs: 0 })).rejects.toThrow(/at least 1/);
  });
});
