import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it, onTestFinished } from "vitest";
import { AGENT_KEY, ok, purchase, startFakeApi } from "./fake-api.ts";

const ARGS = ["--import", "tsx", resolve(import.meta.dirname, "../src/main.ts")];

function start(env: Record<string, string>): ChildProcess & { stdout: NodeJS.ReadableStream; stderr: NodeJS.ReadableStream } {
  const child = spawn(process.execPath, ARGS, { env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  onTestFinished(() => void child.kill("SIGKILL"));
  return child;
}

it("serves the tools over stdio", async () => {
  const api = await startFakeApi(() => ok(purchase()));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ARGS,
    env: { BROWSERNET_API_URL: api.url, BROWSERNET_AGENT_KEY: AGENT_KEY },
    stderr: "pipe",
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  onTestFinished(() => client.close());
  expect((await client.listTools()).tools).toHaveLength(10);
  const result = await client.callTool({ name: "get_purchase", arguments: { purchase_id: "pur_1" } });
  expect(result.structuredContent).toMatchObject({ purchase: { state: "awaiting_approval" } });
});

it("writes only protocol messages to stdout and exits when stdin closes", async () => {
  const child = start({ BROWSERNET_API_URL: "http://localhost:9", BROWSERNET_AGENT_KEY: AGENT_KEY });
  const output = text(child.stdout);
  const log = text(child.stderr);
  const initialize = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };
  child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: initialize })}\n`);
  await once(child.stdout, "data");
  child.stdin?.end();
  const [code] = await once(child, "exit");
  expect(code).toBe(0);
  const lines = (await output).trim().split("\n");
  expect(lines.map((line) => JSON.parse(line))).toEqual([expect.objectContaining({ jsonrpc: "2.0", id: 1 })]);
  expect(await log).toContain("ready");
  expect(await log).not.toContain(AGENT_KEY);
});

it.each<[string, Record<string, string>]>([
  ["the key is missing", { BROWSERNET_API_URL: "http://localhost:4100" }],
  ["the address is missing", { BROWSERNET_AGENT_KEY: AGENT_KEY }],
  ["the address is not local", { BROWSERNET_API_URL: "http://evil.test", BROWSERNET_AGENT_KEY: AGENT_KEY }],
])("explains itself on stderr and exits with 1 when %s", async (_label, env) => {
  const child = start(env);
  const [output, log, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "exit")]);
  expect(code).toBe(1);
  expect(output).toBe("");
  expect(log).toMatch(/BROWSERNET_API_URL|apiUrl/);
  expect(log).not.toContain(AGENT_KEY);
});
