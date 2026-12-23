import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import {
  AuditEventSchema,
  BROWSERNET_USER_AGENT,
  MetricsSchema,
  type Purchase,
  PurchaseSchema,
  type PurchaseState,
  ReceiptSchema,
  type SandboxRoute,
} from "@browsernet/contracts";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { loadOrCreateCredentials } from "../src/credentials.ts";
import { startStack, type StackOptions } from "../src/index.ts";
import { rawRequest } from "./helpers.ts";
import { browserProcessesUnder, isRunning } from "./processes.ts";

const FREE_PORTS = { api: 0, sandbox: 0, payment: 0, rogue: 0 };
const TIMING = { walletPollMs: 20, reconcileInitialMs: 20, reconcileMaxMs: 100, orderWatchIntervalMs: 100 };
const AuditSchema = z.object({ events: z.array(AuditEventSchema), intact: z.boolean() });

interface Access {
  apiUrl: string;
  ownerToken: string;
  agentKey: string;
}

function clientFor(access: Access) {
  async function call(as: "agent" | "owner", method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`${access.apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${as === "agent" ? access.agentKey : access.ownerToken}`,
        ...(body !== undefined && { "content-type": "application/json" }),
        ...headers,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as unknown };
  }
  return {
    call,
    async request(merchantId: string, key: string): Promise<Purchase> {
      const body = { merchantId, sku: "BN-OK", quantity: 1, maxTotal: 6000, reason: "Stack test" };
      const response = await call("agent", "POST", "/v1/purchases", body, { "idempotency-key": key });
      expect(response.status).toBe(202);
      return PurchaseSchema.parse(response.body);
    },
    async leaves(id: string, states: PurchaseState[]): Promise<Purchase> {
      const response = await call("agent", "GET", `/v1/purchases/${id}?wait_ms=25000&while=${states.join(",")}`);
      expect(response.status).toBe(200);
      return PurchaseSchema.parse(response.body);
    },
  };
}

async function open(options: StackOptions) {
  const stack = await startStack({ ports: FREE_PORTS, timeScale: 0.05, timing: TIMING, ...options });
  onTestFinished(() => stack.close());
  return stack;
}

function refusesConnections(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port: Number(new URL(url).port) });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
  });
}

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "browsernet-stack-"));
  onTestFinished(() => rm(path, { recursive: true, force: true }));
  return path;
}

describe("the real stack", { timeout: 60_000 }, () => {
  it.each<SandboxRoute>(["ucp", "browser"])("buys BN-OK over HTTP through the %s route", async (route) => {
    const stack = await open({ routes: [route] });
    const { call, request, leaves } = clientFor(stack);
    const { merchant } = stack.sandbox;

    expect((await call("agent", "GET", "/v1/merchants")).body).toEqual([{ id: merchant.id, name: merchant.name, currency: "USD", routes: [route] }]);

    const draft = await request(merchant.id, "one");
    expect((await request(merchant.id, "one")).id).toBe(draft.id);
    const quoted = await leaves(draft.id, ["draft", "quoted"]);
    expect(quoted).toMatchObject({ state: "awaiting_approval", quote: { route, totals: { subtotal: 4200, shipping: 500, tax: 336, total: 5036 } }, submittedAt: null });
    expect(stack.sandbox.ledger().flatMap((entry) => entry.orders)).toEqual([]);

    const approve = (as: "agent" | "owner", quoteHash: string | null) => call(as, "POST", `/v1/purchases/${draft.id}/approve`, { quoteHash });
    expect((await approve("agent", quoted.quoteHash)).status).toBe(403);
    expect((await approve("owner", "0".repeat(64))).body).toMatchObject({ error: { code: "QUOTE_CHANGED" } });
    expect((await approve("owner", quoted.quoteHash)).status).toBe(200);
    const done = await leaves(draft.id, ["awaiting_approval", "approved", "paying", "submitted"]);
    expect(done).toMatchObject({ state: "confirmed", failure: null, handoff: null, order: { total: 5036, status: "placed", refunded: 0 }, card: { last4: "1984" } });

    const receipt = ReceiptSchema.parse((await call("agent", "GET", `/v1/purchases/${draft.id}/receipt`)).body);
    expect(receipt).toMatchObject({ purchaseId: draft.id, totals: { total: 5036 }, order: { id: done.order?.id } });

    const audit = AuditSchema.parse((await call("owner", "GET", `/v1/purchases/${draft.id}/audit`)).body);
    expect(audit.intact).toBe(true);
    const states = audit.events.map((event) => event.type).filter((type) => type.startsWith("state."));
    expect(states).toEqual(["state.draft", "state.quoted", "state.awaiting_approval", "state.approved", "state.paying", "state.submitted", "state.confirmed"]);
    expect(audit.events.map((event) => event.hash)).toContain(receipt.auditHead);

    const metrics = MetricsSchema.parse((await call("owner", "GET", "/v1/metrics")).body);
    expect(metrics).toMatchObject({ purchases: 1, byState: { confirmed: 1 }, submitted: 1, confirmedCompletionRate: 1, unknownOutcomeRate: 0 });

    expect(stack.sandbox.ledger()).toEqual([
      expect.objectContaining({
        route,
        sku: "BN-OK",
        submits: 1,
        distinctSubmits: 1,
        orders: [expect.objectContaining({ id: done.order?.id, total: 5036, charged: 5036, refunded: 0 })],
      }),
    ]);
    for (const { userAgents } of stack.sandbox.ledger()) expect(new Set(userAgents)).toEqual(new Set([BROWSERNET_USER_AGENT]));
    expect(await stack.scanForCards()).toEqual([]);

    const browsers = await browserProcessesUnder(process.pid);
    if (route === "browser") expect(browsers.length).toBeGreaterThan(0);
    await stack.close();
    await vi.waitFor(() => expect(browsers.filter(isRunning)).toEqual([]), 10_000);
    for (const url of [stack.apiUrl, stack.sandbox.sandboxOrigin, stack.sandbox.paymentOrigin, stack.sandbox.rogueOrigin]) {
      expect(await refusesConnections(url), url).toBe(true);
    }
  });

  it.each<SandboxRoute>(["ucp", "browser"])("closes while a %s purchase and a long poll are in flight", async (route) => {
    const stack = await open({ routes: [route], timeScale: 1 });
    const { id } = await clientFor(stack).request(stack.sandbox.merchant.id, "one");
    const port = Number(new URL(stack.apiUrl).port);
    const headers = { host: `localhost:${port}`, authorization: `Bearer ${stack.agentKey}` };
    const poll = rawRequest(port, `/v1/purchases/${id}?wait_ms=25000&while=draft,quoted,awaiting_approval`, headers);
    // Sent after the poll, so its answer means that the server already has the poll.
    await rawRequest(port, "/healthz", headers);
    if (route === "browser") await vi.waitFor(async () => expect((await browserProcessesUnder(process.pid)).length).toBeGreaterThan(0), 20_000);
    const startedAt = performance.now();
    await Promise.all([stack.close(), stack.close()]);
    expect(performance.now() - startedAt).toBeLessThan(15_000);
    expect((await poll).status).toBe(503);
    await vi.waitFor(async () => expect(await browserProcessesUnder(process.pid)).toEqual([]), 10_000);
  });

  it("releases every port when a later part cannot start", async () => {
    const first = await open({ routes: ["ucp"] });
    const port = Number(new URL(first.apiUrl).port);
    await expect(startStack({ routes: ["ucp"], ports: { ...FREE_PORTS, api: port } })).rejects.toThrow(`Another program already uses port ${port}.`);
    expect((await fetch(`${first.apiUrl}/healthz`)).status).toBe(200);
  });

  it("leaves no address of localhost to another program", async () => {
    const stack = await open({ routes: ["ucp"] });
    const port = Number(new URL(stack.apiUrl).port);
    for (const host of ["127.0.0.1", "::1"]) {
      const other = createServer();
      other.listen({ host, port, exclusive: true });
      await expect(once(other, "listening"), host).rejects.toThrow("EADDRINUSE");
    }
    const { status, body } = await clientFor(stack).call("owner", "GET", "/v1/app");
    expect(status).toBe(200);
    // Agents look the name up, so it has to lead here. BrowserNet's own programs do not depend on that.
    expect(body).toMatchObject({ mcpUrl: `http://localhost:${port}/mcp`, stdio: { env: { BROWSERNET_API_URL: `http://127.0.0.1:${port}` } } });
  });

  it("keeps purchases in the data directory", async () => {
    const dataDir = join(await temporaryDirectory(), "db");
    const first = await open({ routes: ["ucp"], dataDir });
    const { id } = await clientFor(first).request(first.sandbox.merchant.id, "one");
    await clientFor(first).leaves(id, ["draft", "quoted"]);
    await first.close();
    const second = await open({ routes: ["ucp"], dataDir });
    expect((await clientFor(second).call("owner", "GET", `/v1/purchases/${id}`)).body).toMatchObject({ id, state: "awaiting_approval" });
  });
});

describe("credentials", () => {
  it("are random, readable by the user only, and stay the same", async () => {
    const path = join(await temporaryDirectory(), "new", "credentials.json");
    const [first, second] = await Promise.all([loadOrCreateCredentials(path), loadOrCreateCredentials(path)]);
    expect(second).toEqual(first);
    expect(first.ownerToken).not.toBe(first.agentKey);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await loadOrCreateCredentials(path)).toEqual(first);
  });
});

describe("the process", { timeout: 60_000 }, () => {
  it.each(["SIGINT", "SIGTERM"] as const)("prints no secret and leaves nothing behind after %s", async (signal) => {
    const dataDir = await temporaryDirectory();
    const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "run-stack.ts"), dataDir], { stdio: ["ignore", "pipe", "pipe"] });
    onTestFinished(() => void child.kill("SIGKILL"));
    const exited = once(child, "exit");
    const output = text(child.stdout);
    const errors = text(child.stderr);
    let seen = "";
    child.stdout.on("data", (chunk: Buffer) => (seen += chunk.toString("utf8")));
    await vi.waitFor(() => expect(seen).toContain("Credentials: "), 20_000);

    const apiUrl = /BrowserNet API: (\S+)/.exec(seen)?.[1] ?? "";
    const secrets = z.object({ ownerToken: z.string(), agentKey: z.string() }).parse(JSON.parse(await readFile(join(dataDir, "credentials.json"), "utf8")));
    const client = clientFor({ apiUrl, ...secrets });
    const [merchant] = z.array(z.object({ id: z.string() })).parse((await client.call("agent", "GET", "/v1/merchants")).body);
    const { id } = await client.request(merchant?.id ?? "", "one");
    expect((await client.leaves(id, ["draft", "quoted"])).state).toBe("awaiting_approval");
    const browsers = await browserProcessesUnder(child.pid ?? 0);
    expect(browsers.length).toBeGreaterThan(0);

    child.kill(signal);
    expect(await exited).toEqual([0, null]);
    await vi.waitFor(() => expect(browsers.filter(isRunning)).toEqual([]), 10_000);
    const everything = `${await output}${await errors}`;
    expect(everything).toContain("Shutting down.");
    expect(everything).toContain(join(dataDir, "credentials.json"));
    for (const secret of Object.values(secrets)) expect(everything).not.toContain(secret);
  });
});
