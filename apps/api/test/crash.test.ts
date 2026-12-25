import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type LedgerEntry, type Merchant, type Purchase, PurchaseSchema, type PurchaseState, type RouteKind, type ScenarioSku } from "@browsernet/contracts";
import { startSandbox } from "@browsernet/sandbox";
import { describe, expect, it, type TestContext, vi } from "vitest";
import { AGENT_KEY, AUTH, bearer, OWNER_TOKEN } from "./helpers.ts";
import { browserProcessesUnder } from "./processes.ts";

const BEFORE_PAYING: PurchaseState[] = ["awaiting_approval", "approved"];
const UNSETTLED: PurchaseState[] = ["draft", "quoted", "awaiting_approval", "approved", "paying", "submitted"];

interface Running {
  call(token: string, method: "GET" | "POST", path: string, body?: unknown): Promise<Purchase>;
  leaves(id: string, states: PurchaseState[]): Promise<Purchase>;
  /** SIGKILL, so that nothing in the process gets to clean up, and then waits until it is gone. */
  kill(): Promise<void>;
}

/** These tests run side by side, so every clean-up has to be tied to the test's own context. */
type OnFinished = TestContext["onTestFinished"];

async function boot(merchant: Merchant, dataDir: string, onTestFinished: OnFinished): Promise<Running> {
  const options = JSON.stringify({ merchant, dataDir, auth: AUTH });
  // A killed process cannot remove the profile of its browser, so that goes where the test clears up.
  const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "run-crashable.ts"), options], { env: { ...process.env, TMPDIR: dirname(dataDir) }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));

  let killing: Promise<void> | undefined;
  const kill = () =>
    (killing ??= (async () => {
      // Frozen first, so that it can neither go on with the payment nor start a browser that is missed here.
      child.kill("SIGSTOP");
      const browsers = await browserProcessesUnder(child.pid ?? 0);
      child.kill("SIGKILL");
      await exited;
      // Chrome outlives a killed parent. It cannot reach anything, because its proxy died with BrowserNet.
      for (const pid of browsers) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone: helpers end together with their browser.
        }
      }
    })());
  onTestFinished(kill);
  const port = await vi.waitFor(() => {
    const found = /^ready (\d+)$/m.exec(output)?.[1];
    if (found === undefined) throw new Error(`BrowserNet did not start:\n${output}`);
    return found;
  }, 60_000);

  const call: Running["call"] = async (token, method, path, body) => {
    const response = await fetch(`http://localhost:${port}/v1/purchases${path}`, {
      method,
      headers: { ...bearer(token), ...(body !== undefined && { "content-type": "application/json", "idempotency-key": "crash-test" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const answer: unknown = await response.json();
    expect(response.ok, JSON.stringify(answer)).toBe(true);
    return PurchaseSchema.parse(answer);
  };
  return { call, kill, leaves: (id, states) => call(OWNER_TOKEN, "GET", `/${id}?wait_ms=25000&while=${states.join(",")}`) };
}

type Moment = "paying" | "payment received";

/** Buys `sku`, kills BrowserNet at `moment`, and starts it again on the same database. The merchant never stops. */
async function buyThroughACrash(route: RouteKind, sku: ScenarioSku, moment: Moment, { onTestFinished }: TestContext): Promise<{ purchase: Purchase; entries: LedgerEntry[] }> {
  const sandbox = await startSandbox({ port: 0, paymentPort: 0, roguePort: 0, timeScale: 0.2 });
  onTestFinished(() => sandbox.close());
  const directory = await mkdtemp(join(tmpdir(), "browsernet-crash-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const merchant: Merchant = { ...sandbox.merchant, routes: [route] };
  const dataDir = join(directory, "db");

  const first = await boot(merchant, dataDir, onTestFinished);
  const { id } = await first.call(AGENT_KEY, "POST", "", { merchantId: merchant.id, sku, quantity: 1, maxTotal: 20_000, reason: "Crash test" });
  const { quoteHash } = await first.leaves(id, ["draft", "quoted"]);
  await first.call(OWNER_TOKEN, "POST", `/${id}/approve`, { quoteHash });
  if (moment === "paying") expect((await first.leaves(id, BEFORE_PAYING)).state).toBe("paying");
  else await vi.waitFor(() => expect(sandbox.ledger()[0]?.submits).toBe(1), { timeout: 30_000, interval: 2 });
  await first.kill();

  const second = await boot(merchant, dataDir, onTestFinished);
  const purchase = await second.leaves(id, UNSETTLED);
  return { purchase, entries: sandbox.ledger() };
}

describe("BrowserNet killed while the merchant lives on", { timeout: 90_000 }, () => {
  it.concurrent.for<RouteKind>(["ucp", "browser"])("finds the one order whose payment was under way, by %s", async (route, context) => {
    const { purchase, entries } = await buyThroughACrash(route, "BN-SLOW", "payment received", context);
    expect(purchase).toMatchObject({ state: "confirmed", failure: null });
    expect(entries).toMatchObject([{ submits: 1, distinctSubmits: 1, orders: [{ id: purchase.order?.id, charged: purchase.approval?.total }] }]);
  });

  it.concurrent.for<RouteKind>(["ucp", "browser"])("sends nothing after dying before the submission, by %s", async (route, context) => {
    const { purchase, entries } = await buyThroughACrash(route, "BN-SLOW", "paying", context);
    expect(purchase).toMatchObject({ state: "failed", failure: { code: "CHECKOUT_INTERRUPTED" }, submittedAt: null });
    expect(entries).toMatchObject([{ submits: 0, orders: [] }]);
  });

  it.concurrent("repeats a payment the merchant lost only with its first idempotency key, by ucp", async (context) => {
    const { purchase, entries } = await buyThroughACrash("ucp", "BN-CRASH-NO-ORDER", "payment received", context);
    expect(purchase.state).toBe("confirmed");
    expect(entries).toMatchObject([{ submits: 2, distinctSubmits: 1, orders: [{ id: purchase.order?.id, charged: purchase.approval?.total }] }]);
  });

  it.concurrent("never repeats a payment the merchant lost, by browser", async (context) => {
    const { purchase, entries } = await buyThroughACrash("browser", "BN-CRASH-NO-ORDER", "payment received", context);
    expect(purchase).toMatchObject({ state: "failed", failure: { code: "NO_ORDER_FOUND" } });
    expect(entries).toMatchObject([{ submits: 1, distinctSubmits: 1, orders: [] }]);
  });
});
