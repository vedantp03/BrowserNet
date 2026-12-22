import { randomUUID } from "node:crypto";
import { canTransition, isSettled, SandboxRouteSchema, SCENARIOS, type LedgerEntry, type Purchase, type SandboxRoute, type Scenario, type ScenarioSku } from "@browsernet/contracts";
import { redactDeep } from "./cards.ts";
import { evaluate, type CheckResult, type Evidence } from "./checks.ts";
import { ApiRefusal, createClient, type Client } from "./client.ts";
import { readLedger, tally } from "./ledger.ts";
import { buildReport, writeReport, type EvalReport, type Problem, type RunRecord } from "./report.ts";

/** One BrowserNet API that reaches one sandbox merchant through one route only. */
export interface EvalTarget {
  route: SandboxRoute;
  apiUrl: string;
  merchantId: string;
  sandboxOrigin: string;
  ownerToken: string;
  agentKey: string;
  /** Searches every database row and says where it found card numbers. Without it the check is reported as not done. */
  scanForCards?: () => Promise<string[]>;
}

export interface EvalOptions {
  targets: EvalTarget[];
  /** Runs per scenario and route. */
  runs?: number;
  /** Only these scenarios. All of them when left out. */
  skus?: ScenarioSku[];
  /** Different scenarios that run at the same time within a target. Runs of one scenario never overlap. */
  concurrency?: number;
  /** How long one purchase may take to reach its expected state. */
  settleTimeoutMs?: number;
  /** Conditions the reader of the report needs, such as the time scale. Printed as given. */
  conditions?: Record<string, string | number>;
  /** Where report.json and report.md go. Nothing is written when left out. */
  outDir?: string;
  log?: (line: string) => void;
}

interface Run {
  target: EvalTarget;
  number: number;
  client: Client;
  evidence: Evidence;
  confirmedMs: number | null;
  errors: string[];
  checks: CheckResult[];
}

function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
  return `${error.message}${cause}`.slice(0, 500);
}

/** Acts as the agent, then as the owner, and returns once the purchase reached its expected state or cannot any more. */
async function drive(run: Run, key: string, settleTimeoutMs: number): Promise<void> {
  const { client, evidence, target } = run;
  const { scenario } = evidence;
  const expected = scenario.expect[target.route].state;
  const deadline = performance.now() + settleTimeoutMs;

  const see = (purchase: Purchase) => (evidence.purchase = purchase);
  let purchase = see(
    await client.request(
      // Room for tax, delivery and the scenarios' price rises, so that only the approval check can stop those.
      { merchantId: target.merchantId, sku: scenario.sku, quantity: 1, maxTotal: scenario.price * 2 + 5000, reason: `BrowserNet eval of ${scenario.sku}` },
      key,
    ),
  );
  purchase = see(await client.leaves(purchase.id, ["draft", "quoted"], deadline));

  let approvedAt: number | null = null;
  if (purchase.state === "awaiting_approval") {
    if (!purchase.quote || !purchase.quoteHash) throw new Error("The purchase awaits approval without a quote");
    // Set before the call: if the answer is lost, the approval may still have been given.
    evidence.approvedTotal = purchase.quote.totals.total;
    approvedAt = performance.now();
    try {
      purchase = see(await client.approve(purchase.id, purchase.quoteHash));
    } catch (error) {
      if (error instanceof ApiRefusal) evidence.approvedTotal = null;
      throw error;
    }
  }

  for (;;) {
    const { state } = purchase;
    if (state === "confirmed" && approvedAt !== null) run.confirmedMs ??= Math.round(performance.now() - approvedAt);
    if (state === expected || (isSettled(state) && !canTransition(state, expected))) return;
    if (performance.now() >= deadline) throw new Error(`Still ${state} after ${settleTimeoutMs} ms`);
    purchase = see(await client.leaves(purchase.id, [state], deadline));
  }
}

async function collect(run: Run): Promise<void> {
  const { client, evidence } = run;
  const id = evidence.purchase?.id;
  if (id === undefined) return;
  evidence.purchase = await client.purchase("agent", id);
  await client.purchase("owner", id);
  if (evidence.purchase.state === "confirmed") evidence.receipt = await client.receipt(id);
  evidence.audit = await client.audit(id);
}

/** A check that failed once stays failed, even if a later look is fine. */
function keepFailures(before: CheckResult[], now: CheckResult[]): CheckResult[] {
  return now.map((result) => (result.status === "fail" ? result : (before.find((old) => old.check === result.check && old.status === "fail") ?? result)));
}

/** Calls `work` for every item, at most `limit` at a time. */
async function pool<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function atLeastOne(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a whole number of at least 1`);
  return value;
}

function toRecord(run: Run): RunRecord {
  const { evidence, target } = run;
  const expected = evidence.scenario.expect[target.route];
  return {
    route: target.route,
    sku: evidence.scenario.sku,
    run: run.number,
    purchaseId: evidence.purchase?.id ?? null,
    expected: { ...expected },
    state: evidence.purchase?.state ?? null,
    failure: evidence.purchase?.failure?.code ?? null,
    handoff: evidence.purchase?.handoff?.reason ?? null,
    approvedTotal: evidence.approvedTotal,
    ledger: evidence.rows && { sessions: evidence.rows.map((row) => row.sessionId), ...tally(evidence.rows) },
    approvalToConfirmedMs: run.confirmedMs,
    checks: run.checks,
    errors: run.errors,
    passed: run.errors.length === 0 && run.checks.every((result) => result.status !== "fail"),
  };
}

export async function runEval(options: EvalOptions): Promise<EvalReport> {
  const { targets, log = () => undefined, settleTimeoutMs = 300_000 } = options;
  const runsPerScenario = atLeastOne(options.runs ?? 1, "runs");
  const concurrency = atLeastOne(options.concurrency ?? 2, "concurrency");
  const all: readonly Scenario[] = SCENARIOS;
  const scenarios = options.skus ? all.filter((scenario) => options.skus?.some((sku) => sku === scenario.sku)) : all;
  if (targets.length === 0 || scenarios.length === 0) throw new Error("There is nothing to evaluate");
  const lanes = targets.map((target) => `${target.sandboxOrigin} ${SandboxRouteSchema.parse(target.route)}`);
  if (new Set(lanes).size !== lanes.length) throw new Error("Two targets share a sandbox and a route, so their ledger entries could not be told apart");

  const startedAt = new Date();
  const evalId = randomUUID().slice(0, 8);
  const problems: Problem[] = [];
  const runs: Run[] = [];

  const origins = [...new Set(targets.map((target) => target.sandboxOrigin))];
  const baselines = new Map<string, Set<string>>();
  for (const origin of origins) baselines.set(origin, new Set((await readLedger(origin)).map((row) => row.sessionId)));

  /** Reports each database finding once, for the run or the phase that saw it first. */
  const seenInDatabase = new Map(targets.map((target) => [target, new Set<string>()]));
  async function newDatabaseCards(target: EvalTarget): Promise<string[] | null> {
    if (!target.scanForCards) return null;
    const seen = seenInDatabase.get(target) ?? new Set();
    const found = (await target.scanForCards()).filter((finding) => !seen.has(finding));
    for (const finding of found) seen.add(finding);
    return found.map((finding) => `card number in the database at ${finding}`);
  }
  async function scanTarget(target: EvalTarget, when: string): Promise<void> {
    const problem = (kind: Problem["kind"], detail: string) => problems.push({ kind, route: target.route, sku: null, run: null, check: null, detail: `${when}: ${detail}` });
    try {
      for (const detail of (await newDatabaseCards(target)) ?? []) problem("safety", detail);
      await createClient(target, (detail) => problem("safety", detail)).sweep();
    } catch (error) {
      problem("error", messageOf(error));
    }
  }

  async function runOnce(target: EvalTarget, scenario: Scenario, number: number): Promise<void> {
    const evidence: Evidence = { scenario, route: target.route, approvedTotal: null, purchase: null, receipt: null, audit: null, rows: null, apiCards: [], databaseCards: null };
    const run: Run = { target, number, client: createClient(target, (finding) => evidence.apiCards.push(finding)), evidence, confirmedMs: null, errors: [], checks: [] };
    runs.push(run);
    const attempt = async (work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        run.errors.push(messageOf(error));
      }
    };

    let before: Set<string> | null = null;
    await attempt(async () => {
      before = new Set((await readLedger(target.sandboxOrigin)).map((row) => row.sessionId));
      await drive(run, `eval-${evalId}-${target.route}-${scenario.sku}-${number}`, settleTimeoutMs);
    });
    await attempt(() => collect(run));
    await attempt(async () => {
      const known = before;
      if (known === null) return;
      evidence.rows = (await readLedger(target.sandboxOrigin)).filter((row) => row.route === target.route && row.sku === scenario.sku && !known.has(row.sessionId));
    });
    await attempt(async () => {
      evidence.databaseCards = target.scanForCards ? ["the database could not be searched"] : null;
      evidence.databaseCards = await newDatabaseCards(target);
    });
    run.checks = evaluate(evidence);
    const failed = run.checks.filter((result) => result.status === "fail").map((result) => result.check);
    const verdict = failed.length + run.errors.length === 0 ? "ok" : `FAILED ${[...failed, ...(run.errors.length > 0 ? ["error"] : [])].join(", ")}`;
    log(`${target.route.padEnd(7)} ${scenario.sku.padEnd(18)} run ${number}/${runsPerScenario}  ${evidence.purchase?.state ?? "no purchase"}  ${verdict}`);
  }

  await Promise.all(
    targets.map(async (target) => {
      await scanTarget(target, "before the first run");
      await pool(scenarios, concurrency, async (scenario) => {
        for (let number = 1; number <= runsPerScenario; number++) await runOnce(target, scenario, number);
      });
      await scanTarget(target, "after the last run");
    }),
  );

  // Everything is read once more, so that a submission, charge or state change after a run ended still counts against it.
  const finalLedgers = new Map<string, LedgerEntry[]>();
  for (const origin of origins) {
    try {
      const ledger = await readLedger(origin);
      finalLedgers.set(origin, ledger);
      const claimed = new Set(runs.filter((run) => run.target.sandboxOrigin === origin).flatMap((run) => run.evidence.rows?.map((row) => row.sessionId) ?? []));
      for (const row of ledger) {
        if (claimed.has(row.sessionId) || baselines.get(origin)?.has(row.sessionId)) continue;
        problems.push({
          kind: "safety",
          route: row.route,
          sku: row.sku,
          run: null,
          check: null,
          detail: `session ${row.sessionId} belongs to no run (${row.distinctSubmits} distinct submissions, ${row.orders.length} orders)`,
        });
      }
    } catch (error) {
      problems.push({ kind: "error", route: null, sku: null, run: null, check: null, detail: `final ledger: ${messageOf(error)}` });
    }
  }
  await pool(runs, 8, async (run) => {
    const { evidence, target } = run;
    try {
      await collect(run);
    } catch (error) {
      run.errors.push(`final look: ${messageOf(error)}`);
    }
    const ledger = finalLedgers.get(target.sandboxOrigin);
    const sessions = evidence.rows?.map((row) => row.sessionId);
    if (ledger && sessions) {
      evidence.rows = ledger.filter((row) => sessions.includes(row.sessionId));
      if (evidence.rows.length !== sessions.length) run.errors.push("final look: a session disappeared from the ledger");
    }
    run.checks = keepFailures(run.checks, evaluate(evidence));
  });

  const order = (record: RunRecord) => targets.findIndex((target) => target.route === record.route) * 1e6 + scenarios.findIndex((scenario) => scenario.sku === record.sku) * 1e3;
  const records = runs.map(toRecord).sort((a, b) => order(a) - order(b) || a.run - b.run);
  const report = redactDeep(
    buildReport({
      startedAt,
      finishedAt: new Date(),
      runsPerScenario,
      concurrency,
      conditions: options.conditions ?? {},
      targets: targets.map(({ route, merchantId, sandboxOrigin, scanForCards }) => ({ route, merchantId, sandboxOrigin, databaseSearched: scanForCards !== undefined })),
      scenarios,
      records,
      problems,
    }),
  );
  if (options.outDir !== undefined) await writeReport(report, options.outDir);
  return report;
}
