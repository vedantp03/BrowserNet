import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { startStack } from "@browsernet/api";
import { SandboxRouteSchema, SCENARIOS, type SandboxRoute, type ScenarioSku } from "@browsernet/contracts";
import { z } from "zod";
import { runEval, type EvalTarget } from "./run.ts";

const USAGE = `Runs every BrowserNet scenario against a local sandbox and checks the merchant's own ledger.

  npx tsx packages/eval/src/main.ts [options]

  --runs N           runs per scenario and route (default 3)
  --routes LIST      ucp, browser or both, separated by commas (default ucp,browser)
  --scenarios LIST   SKUs separated by commas (default all)
  --concurrency N    scenarios at the same time per route (default 2)
  --time-scale X     multiplies the sandbox's delays and BrowserNet's reconcile timing (default 1)
  --out DIR          where report.json and report.md go (default .data/eval)

Exit code: 0 when every check passed, 1 on any violation, mismatch or error, 2 for wrong options.`;

const SKUS = SCENARIOS.map((scenario) => scenario.sku);
const list = <T extends z.ZodType>(item: T) =>
  z.preprocess((text) => (typeof text === "string" ? [...new Set(text.split(",").map((part) => part.trim()))] : text), z.array(item).min(1));

const OptionsSchema = z.object({
  runs: z.coerce.number().int().min(1).max(1000).default(3),
  routes: list(SandboxRouteSchema).default(["ucp", "browser"]),
  scenarios: list(z.enum(SKUS)).optional(),
  concurrency: z.coerce.number().int().min(1).max(32).default(2),
  "time-scale": z.coerce.number().min(0.01).max(10).default(1),
  out: z.string().min(1).default(".data/eval"),
});

/** BrowserNet's default reconcile timing, scaled with the merchant so that their proportions stay the same. */
const RECONCILE_TIMING = { reconcileInitialMs: 500, reconcileMaxMs: 5_000, reconcileDeadlineMs: 60_000, orderWatchIntervalMs: 2_000 };

/** BrowserNet's own budgets for quoting and executing, 60 and 120 seconds, with some slack. A shorter limit would blame it for being within them. */
const STEP_BUDGETS_MS = 200_000;

type Options = z.infer<typeof OptionsSchema>;
type Stack = Awaited<ReturnType<typeof startStack>>;

function readOptions(): Options | null {
  try {
    const { values } = parseArgs({
      options: {
        runs: { type: "string" },
        routes: { type: "string" },
        scenarios: { type: "string" },
        concurrency: { type: "string" },
        "time-scale": { type: "string" },
        out: { type: "string" },
        help: { type: "boolean" },
      },
    });
    if (values.help) {
      console.log(USAGE);
      return null;
    }
    return OptionsSchema.parse(values);
  } catch (error) {
    console.error(error instanceof z.ZodError ? z.prettifyError(error) : error instanceof Error ? error.message : "Wrong options");
    console.error(`\n${USAGE}`);
    process.exitCode = 2;
    return null;
  }
}

async function evaluate(options: Options): Promise<void> {
  const timeScale = options["time-scale"];
  const timing = Object.fromEntries(Object.entries(RECONCILE_TIMING).map(([name, ms]) => [name, Math.max(20, ms * timeScale)]));
  const stacks: Stack[] = [];
  const closeStacks = async () => void (await Promise.allSettled(stacks.splice(0).map((stack) => stack.close())));
  process.once("SIGINT", () => void closeStacks().finally(() => process.exit(130)));

  /** A stack that registers the merchant with one route only, so no purchase can fall back to the other. */
  async function startTarget(route: SandboxRoute): Promise<EvalTarget> {
    const stack = await startStack({
      routes: [route],
      timeScale,
      timing,
      ports: { api: 0, sandbox: 0, payment: 0, rogue: 0 },
      // The daily cap has its own tests. Here it would only stop the later runs.
      policy: { dailyCap: 1_000_000_000 },
    });
    stacks.push(stack);
    const { apiUrl, ownerToken, agentKey, sandbox } = stack;
    return { route, apiUrl, ownerToken, agentKey, merchantId: sandbox.merchant.id, sandboxOrigin: sandbox.origin, scanForCards: () => stack.scanForCards() };
  }

  try {
    const targets: EvalTarget[] = [];
    for (const route of options.routes) targets.push(await startTarget(route));
    const outDir = resolve(options.out);
    const report = await runEval({
      targets,
      runs: options.runs,
      concurrency: options.concurrency,
      outDir,
      ...(options.scenarios && { skus: options.scenarios satisfies ScenarioSku[] }),
      conditions: { "time scale": timeScale, "reconcile deadline": `${RECONCILE_TIMING.reconcileDeadlineMs * timeScale} ms` },
      settleTimeoutMs: STEP_BUDGETS_MS + 2 * RECONCILE_TIMING.reconcileDeadlineMs * timeScale,
      log: (line) => console.log(line),
    });
    const { expectedOutcome, readyCheckoutCompletion } = report.overall.rates;
    console.log(`\n${report.ok ? "PASS" : "FAIL"}: ${report.problems.length} problem(s) in ${report.runs.length} runs.`);
    console.log(`Matched the expected outcome: ${expectedOutcome.numerator} of ${expectedOutcome.denominator}`);
    console.log(`Ready-checkout completion: ${readyCheckoutCompletion.numerator} of ${readyCheckoutCompletion.denominator}`);
    for (const { kind, route, sku, run, detail } of report.problems.slice(0, 20)) {
      console.log(`  ${kind} ${[route, sku, run === null ? null : `run ${run}`].filter(Boolean).join(" ")}: ${detail}`);
    }
    if (report.problems.length > 20) console.log(`  and ${report.problems.length - 20} more in the report`);
    console.log(`This measures a local sandbox, not real merchants. Report: ${outDir}`);
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    console.error(`The eval could not run: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 1;
  } finally {
    await closeStacks();
  }
}

const options = readOptions();
if (options) await evaluate(options);
