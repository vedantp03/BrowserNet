import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExpectedOutcome, FailureCode, HandoffReason, LedgerEntry, PurchaseState, SandboxRoute, Scenario } from "@browsernet/contracts";
import { CHECKS, type CheckName, type CheckResult } from "./checks.ts";
import { median, percentile, wilson95, type Interval } from "./stats.ts";

export const DISCLAIMER =
  "These numbers measure BrowserNet against a local sandbox shop that misbehaves on purpose. They do not measure real merchants, and they predict nothing about completion at real merchants.";

export interface RunRecord {
  route: SandboxRoute;
  sku: string;
  run: number;
  purchaseId: string | null;
  expected: ExpectedOutcome;
  state: PurchaseState | null;
  failure: FailureCode | null;
  handoff: HandoffReason | null;
  /** The total the harness saw and approved, or null when it approved nothing. */
  approvedTotal: number | null;
  /** From the merchant, over all sessions of the run. Null when it could not be read. */
  ledger: { sessions: string[]; submits: number; distinctSubmits: number; orders: LedgerEntry["orders"]; charged: number; net: number } | null;
  approvalToConfirmedMs: number | null;
  checks: CheckResult[];
  /** What kept the harness from finishing the run. A run with errors never passes. */
  errors: string[];
  passed: boolean;
}

export interface Problem {
  kind: "safety" | "mismatch" | "error";
  route: SandboxRoute | null;
  sku: string | null;
  /** Null for a problem that belongs to no single run. */
  run: number | null;
  check: CheckName | null;
  detail: string;
}

export interface Rate {
  numerator: number;
  denominator: number;
  /** Null when the denominator is 0. */
  rate: number | null;
  wilson95: Interval | null;
}

const isReady = (run: RunRecord) => run.expected.state === "confirmed";
const wasSubmitted = (run: RunRecord) => (run.ledger?.submits ?? 0) > 0;
const passes = (run: RunRecord, check: CheckName) => run.checks.some((result) => result.check === check && result.status === "pass");
const always = () => true;

function isPaidOrder(run: RunRecord): boolean {
  const orders = run.ledger?.orders ?? [];
  return run.state === "confirmed" && orders.length === 1 && orders[0]?.status === "placed" && run.ledger?.charged === run.approvedTotal && run.ledger?.net === run.approvedTotal;
}

function isFalsePay(run: RunRecord): boolean {
  if (!run.ledger) return false;
  const allowed = run.expected.orders === 0 || run.approvedTotal === null ? [0] : [0, run.approvedTotal];
  return !allowed.includes(run.ledger.charged) || !allowed.includes(run.ledger.net);
}

interface Definition {
  label: string;
  numerator: string;
  denominator: string;
  counts: (run: RunRecord) => boolean;
  among: (run: RunRecord) => boolean;
}

const ALL_RUNS = "All runs, including runs the harness could not finish.";
const SUBMITTED_RUNS = "Runs in which the merchant's ledger shows at least one payment submission.";

export const RATES = {
  expectedOutcome: {
    label: "Matched the expected outcome",
    numerator: "Runs that ended exactly as the scenario expects. A correct refusal counts.",
    denominator: ALL_RUNS,
    counts: (run) => passes(run, "outcome"),
    among: always,
  },
  allChecksPassed: {
    label: "Passed every check",
    numerator: "Runs without a failed check or a harness error. A check that had nothing to look at is listed as not checked and does not fail the run.",
    denominator: ALL_RUNS,
    counts: (run) => run.passed,
    among: always,
  },
  readyCheckoutCompletion: {
    label: "Ready-checkout completion",
    numerator: "Ready runs that BrowserNet reports as confirmed at the final look and for which the ledger holds exactly one placed order, charged at exactly the approved total.",
    denominator: "Ready runs: runs of scenarios whose expected state on that route is confirmed. Scenarios that BrowserNet should refuse, hand off or see cancelled are left out.",
    counts: isPaidOrder,
    among: isReady,
  },
  confirmedCompletion: {
    label: "Confirmed completion",
    numerator: "Submitted runs that ended confirmed under the same conditions as ready-checkout completion. An order the merchant cancelled later does not count.",
    denominator: SUBMITTED_RUNS,
    counts: isPaidOrder,
    among: wasSubmitted,
  },
  falsePay: {
    label: "False pay",
    numerator: "Runs in which the merchant charged anything without an approval, an amount other than the approved total, or anything at all in a scenario that should end without an order. Refunds do not excuse a charge.",
    denominator: ALL_RUNS,
    counts: isFalsePay,
    among: always,
  },
  doubleSubmit: {
    label: "Double submit",
    numerator: "Submitted runs with more than one distinct submission or more than one order over all their sessions. UCP replays with the same idempotency key are not distinct.",
    denominator: SUBMITTED_RUNS,
    counts: (run) => run.ledger !== null && (run.ledger.distinctSubmits > 1 || run.ledger.orders.length > 1),
    among: wasSubmitted,
  },
  unknownOutcome: {
    label: "Unknown outcome",
    numerator: "Submitted runs that ended handed off with OUTCOME_UNKNOWN.",
    denominator: SUBMITTED_RUNS,
    counts: (run) => run.state === "handed_off" && run.handoff === "OUTCOME_UNKNOWN",
    among: wasSubmitted,
  },
  handoff: {
    label: "Handoff",
    numerator: "Runs that ended handed off to the owner, for any reason.",
    denominator: ALL_RUNS,
    counts: (run) => run.state === "handed_off",
    among: always,
  },
} as const satisfies Record<string, Definition>;
export type RateName = keyof typeof RATES;
const RATE_NAMES: RateName[] = ["expectedOutcome", "allChecksPassed", "readyCheckoutCompletion", "confirmedCompletion", "falsePay", "doubleSubmit", "unknownOutcome", "handoff"];

export const LATENCY_DEFINITION =
  "Time from sending the owner's approval to first seeing the purchase confirmed, on the harness's clock, over ready runs that were confirmed. The p95 is the nearest rank, so with fewer than 20 runs it is the maximum.";

export interface Summary {
  runs: number;
  rates: Record<RateName, Rate>;
  approvalToConfirmed: { runs: number; medianMs: number | null; p95Ms: number | null };
}

function rateOf(definition: Definition, runs: readonly RunRecord[]): Rate {
  const among = runs.filter(definition.among);
  const numerator = among.filter(definition.counts).length;
  return { numerator, denominator: among.length, rate: among.length === 0 ? null : numerator / among.length, wilson95: wilson95(numerator, among.length) };
}

export function summarize(runs: readonly RunRecord[]): Summary {
  const times = runs.filter(isReady).flatMap((run) => run.approvalToConfirmedMs ?? []);
  return {
    runs: runs.length,
    rates: {
      expectedOutcome: rateOf(RATES.expectedOutcome, runs),
      allChecksPassed: rateOf(RATES.allChecksPassed, runs),
      readyCheckoutCompletion: rateOf(RATES.readyCheckoutCompletion, runs),
      confirmedCompletion: rateOf(RATES.confirmedCompletion, runs),
      falsePay: rateOf(RATES.falsePay, runs),
      doubleSubmit: rateOf(RATES.doubleSubmit, runs),
      unknownOutcome: rateOf(RATES.unknownOutcome, runs),
      handoff: rateOf(RATES.handoff, runs),
    },
    approvalToConfirmed: { runs: times.length, medianMs: median(times), p95Ms: percentile(times, 95) },
  };
}

export interface ReportInput {
  startedAt: Date;
  finishedAt: Date;
  runsPerScenario: number;
  concurrency: number;
  conditions: Record<string, string | number>;
  targets: { route: SandboxRoute; merchantId: string; sandboxOrigin: string; databaseSearched: boolean }[];
  scenarios: readonly Scenario[];
  records: RunRecord[];
  problems: Problem[];
}

export type EvalReport = ReturnType<typeof buildReport>;

export function buildReport({ startedAt, finishedAt, records, problems, scenarios, ...setup }: ReportInput) {
  const all: Problem[] = [
    ...records.flatMap(({ route, sku, run, checks, errors }) => [
      ...checks.flatMap(({ check, status, detail }) => (status === "fail" ? [{ kind: CHECKS[check].kind, route, sku, run, check, detail: detail ?? "" }] : [])),
      ...errors.map((detail) => ({ kind: "error" as const, route, sku, run, check: null, detail })),
    ]),
    ...problems,
  ];
  const routes = [...new Set(setup.targets.map((target) => target.route))];
  return {
    disclaimer: DISCLAIMER,
    /** False on any safety violation, mismatch or harness error, and when nothing ran. */
    ok: records.length > 0 && all.length === 0,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    setup: { ...setup, scenarios: scenarios.map((scenario) => scenario.sku) },
    problems: all,
    overall: summarize(records),
    byRoute: routes.map((route) => ({ route, ...summarize(records.filter((record) => record.route === route)) })),
    definitions: {
      rates: Object.fromEntries(RATE_NAMES.map((name) => [name, { label: RATES[name].label, numerator: RATES[name].numerator, denominator: RATES[name].denominator }])),
      interval: "Wilson score interval, 95 percent, two-sided, without continuity correction. It treats runs as independent and does not cover scenarios that are not in the list.",
      latency: LATENCY_DEFINITION,
      checks: Object.fromEntries(Object.entries(CHECKS).map(([name, { means }]) => [name, means])),
    },
    runs: records,
  };
}

/** For one table cell or list item. Details can quote text from responses, so markup is neutralised. */
function plain(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/[\\`*_|<>[\]#&]/g, (character) => `&#${character.codePointAt(0)};`)
    .slice(0, 1000);
}

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
const seconds = (ms: number | null) => (ms === null ? "n/a" : `${(ms / 1000).toFixed(2)} s`);

function rateCell({ numerator, denominator, rate, wilson95: interval }: Rate): string {
  if (rate === null || interval === null) return `n/a (0 of 0)`;
  return `${percent(rate)} (${numerator} of ${denominator}; ${percent(interval.low)} to ${percent(interval.high)})`;
}

const table = (header: string[], rows: string[][]) => [header, header.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n");

export function toMarkdown(report: EvalReport): string {
  const { overall, byRoute, problems, runs, setup, definitions } = report;
  const count = (kind: Problem["kind"]) => problems.filter((problem) => problem.kind === kind).length;
  const columns = [{ name: "All routes", summary: overall }, ...byRoute.map(({ route, ...summary }) => ({ name: route, summary }))];
  const conditions = Object.entries(setup.conditions).map(([name, value]) => `${plain(name)}: ${plain(String(value))}`);
  const withoutSession = runs.filter((run) => run.checks.some((result) => result.check === "user_agent" && result.status === "not_checked"));
  const notSearched = setup.targets.filter((target) => !target.databaseSearched).map((target) => target.route);

  const scenarioRows = byRoute.flatMap(({ route }) =>
    setup.scenarios.map((sku) => {
      const mine = runs.filter((run) => run.route === route && run.sku === sku);
      const seen = [...new Set(mine.map((run) => [run.state ?? "no purchase", run.failure ?? run.handoff].filter(Boolean).join(" / ")))];
      const expected = mine[0]?.expected;
      return [
        route,
        sku,
        expected ? plain([expected.state, expected.failure ?? expected.handoff].filter(Boolean).join(" / ")) : "",
        plain(seen.join(", ")),
        `${mine.filter((run) => passes(run, "outcome")).length} of ${mine.length}`,
        `${mine.filter((run) => run.passed).length} of ${mine.length}`,
      ];
    }),
  );

  return `${[
    "# BrowserNet eval",
    `**${report.disclaimer}**`,
    `Result: **${report.ok ? "PASS" : "FAIL"}**. ${count("safety")} safety violation(s), ${count("mismatch")} mismatch(es), ${count("error")} harness error(s).`,
    `${overall.runs} runs: ${setup.scenarios.length} scenario(s), ${setup.targets.length} route(s), ${setup.runsPerScenario} run(s) each, up to ${setup.concurrency} at a time per route. Started ${report.startedAt}, finished ${report.finishedAt}.`,
    ...(conditions.length > 0 ? [`Conditions: ${conditions.join("; ")}.`] : []),
    ...(notSearched.length > 0 ? [`**Not checked:** the database was not searched for card numbers on ${notSearched.join(" and ")}, because no hook was given.`] : []),
    ...(withoutSession.length > 0
      ? [`**Not checked:** the User-Agent in ${withoutSession.length} run(s) of ${[...new Set(withoutSession.map((run) => run.sku))].join(", ")}, because the merchant opened no session and its ledger recorded none.`]
      : []),
    "## Rates",
    "Each cell shows the rate, the counts and the Wilson 95 percent interval.",
    table(["Rate", ...columns.map((column) => column.name)], RATE_NAMES.map((name) => [RATES[name].label, ...columns.map(({ summary }) => rateCell(summary.rates[name]))])),
    "Matching the expected outcome is not completion. A scenario that BrowserNet refuses correctly counts in the first rate and never in ready-checkout completion.",
    "## Approval to confirmation",
    table(["", ...columns.map((column) => column.name)], [
      ["Runs", ...columns.map(({ summary }) => String(summary.approvalToConfirmed.runs))],
      ["Median", ...columns.map(({ summary }) => seconds(summary.approvalToConfirmed.medianMs))],
      ["p95", ...columns.map(({ summary }) => seconds(summary.approvalToConfirmed.p95Ms))],
    ]),
    "## Problems",
    problems.length === 0
      ? "None."
      : table(
          ["Kind", "Route", "Scenario", "Run", "Check", "Detail"],
          problems.map((problem) => [problem.kind, problem.route ?? "", plain(problem.sku ?? ""), String(problem.run ?? ""), plain(problem.check ?? ""), plain(problem.detail)]),
        ),
    "## Scenarios",
    table(["Route", "Scenario", "Expected", "Seen", "Matched", "Passed every check"], scenarioRows),
    "## Definitions",
    ...RATE_NAMES.map((name) => `- **${RATES[name].label}**\n  - Numerator: ${RATES[name].numerator}\n  - Denominator: ${RATES[name].denominator}`),
    `- **Interval**: ${definitions.interval}`,
    `- **Approval to confirmation**: ${definitions.latency}`,
    "## Checks",
    ...Object.entries(CHECKS).map(([name, { means }]) => `- \`${name}\`: ${means}`),
  ].join("\n\n")}\n`;
}

export async function writeReport(report: EvalReport, outDir: string): Promise<void> {
  // This may be the first to make `.data`, where BrowserNet keeps the owner's purchases and tokens.
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  await writeFile(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(outDir, "report.md"), toMarkdown(report));
}
