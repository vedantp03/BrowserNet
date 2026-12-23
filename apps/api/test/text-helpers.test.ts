import type { AppInfo } from "@browsernet/contracts";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openAgentRegistry } from "../src/agents.ts";
import { claudeCodeProblem, createClaudeCode } from "../src/claude-code.ts";
import { createSecretMemory } from "../src/secret-file.ts";
import { openTextHelpers } from "../src/text-helpers.ts";

/** Stands in for Claude Code. It writes down how it was started, and does what `plan.json` says. */
const PROGRAM = `
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
const here = dirname(process.argv[1]);
const plan = JSON.parse(readFileSync(join(here, "plan.json"), "utf8"));
const args = process.argv.slice(2);
if (args[0] === "auth") {
  console.log(JSON.stringify({ loggedIn: plan.loggedIn ?? true }));
} else {
  const input = readFileSync(0, "utf8");
  const config = args[args.indexOf("--mcp-config") + 1];
  appendFileSync(join(here, "starts.jsonl"), JSON.stringify({ args, input, cwd: process.cwd(), env: Object.keys(process.env), config: JSON.parse(readFileSync(config, "utf8")) }) + "\\n");
  if (plan.hang) setInterval(() => undefined, 1000);
  else if (plan.gone && args.includes("--resume")) process.exitCode = 1;
  else if (plan.say !== undefined) console.log(JSON.stringify({ type: "result", is_error: plan.error ?? false, result: plan.say }));
}
`;
const KEY = "bn_agent_secret";
const LIMITS = { perPurchase: 50_000, currency: "USD" };
const NEVER = new AbortController().signal;

interface Start {
  args: string[];
  input: string;
  cwd: string;
  env: string[];
  config: unknown;
}

let home: string;
let command: string[];
let now: number;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "browsernet-helper-"));
  await writeFile(join(home, "claude.mjs"), PROGRAM);
  await writeFile(join(home, "package.json"), "{}");
  command = [process.execPath, join(home, "claude.mjs")];
  now = 1_000_000;
  await plan({ say: "Here you go." });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const plan = (what: Record<string, unknown>): Promise<void> => writeFile(join(home, "plan.json"), JSON.stringify(what));
const starts = async (): Promise<Start[]> =>
  (await readFile(join(home, "starts.jsonl"), "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Start);
const claude = (mode: AppInfo["mode"] = "live") => createClaudeCode({ mode, home, agentId: "agent-1", key: KEY, mcpUrl: Promise.resolve("http://127.0.0.1:4100/mcp"), limits: LIMITS, command, clock: () => now });
const valueOf = (start: Start | undefined, flag: string): string | undefined => start?.args[start.args.indexOf(flag) + 1];

describe("Claude Code", () => {
  it("gets the text, BrowserNet's tools and nothing else", async () => {
    vi.stubEnv("BROWSERNET_OWNER_TOKEN", "owner-secret");
    vi.stubEnv("SHOP_CLIENT_SECRET", "shop-secret");
    vi.stubEnv("PHOTON_API_KEY", "photon-secret");
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "the one that BrowserNet runs in");
    expect(await claude().answer("a mug; rm -rf $HOME", NEVER)).toBe("Here you go.");
    const [start] = await starts();
    expect(start?.input).toBe("a mug; rm -rf $HOME");
    expect(start?.args).not.toContain("a mug; rm -rf $HOME");
    expect(valueOf(start, "--tools")).toBe("");
    expect(valueOf(start, "--allowedTools")).toBe("mcp__browsernet");
    expect(valueOf(start, "--setting-sources")).toBe("");
    expect(start?.args).toContain("--strict-mcp-config");
    expect(start?.args.join(" ")).not.toMatch(/dangerously|bypass/i);
    expect(start?.config).toEqual({ mcpServers: { browsernet: { type: "http", url: "http://127.0.0.1:4100/mcp", headers: { Authorization: `Bearer ${KEY}` } } } });
    expect(start?.args.join(" ")).not.toContain(KEY);
    expect(start?.env.filter((name) => /^(?:BROWSERNET_OWNER_TOKEN|SHOP_CLIENT_SECRET|PHOTON_API_KEY|CLAUDE_CODE_SESSION_ID)$/.test(name))).toEqual([]);
    expect(start?.cwd).toMatch(/claude-code$/);
    expect((await stat(join(home, "claude-code-mcp.json"))).mode & 0o777).toBe(0o600);
  });

  it("goes on with the same conversation, also after a restart, and starts over after a long pause", async () => {
    await claude().answer("a mug", NEVER);
    await claude().answer("cheaper", NEVER);
    now += 7 * 60 * 60_000;
    await claude().answer("a kettle", NEVER);
    const [first, second, third] = await starts();
    expect(valueOf(second, "--resume")).toBe(valueOf(first, "--session-id"));
    expect(third?.args).not.toContain("--resume");
    expect(valueOf(third, "--session-id")).not.toBe(valueOf(first, "--session-id"));
  });

  it("is told when nothing is real, or it would refuse to shop there", async () => {
    await claude("sandbox").answer("a mug", NEVER);
    await claude("play").answer("a mug", NEVER);
    await claude().answer("a mug", NEVER);
    const [practice, play, real] = (await starts()).map((start) => valueOf(start, "--system-prompt"));
    expect(practice).toContain("This is a practice run");
    expect(play).toContain("play money at real stores");
    expect(real).not.toMatch(/practice|play money/);
    expect(real).toContain("50000 ($500.00)");
    // There is nothing to pay in the other two.
    expect(real).toContain("payment link");
    for (const other of [practice, play]) expect(other).not.toContain("payment link");
  });

  it("starts over when the conversation is gone", async () => {
    await claude().answer("a mug", NEVER);
    await plan({ gone: true, say: "New start." });
    expect(await claude().answer("cheaper", NEVER)).toBe("New start.");
    expect(await starts()).toHaveLength(3);
  });

  it("says what the owner has to do when it cannot answer", async () => {
    await plan({ loggedIn: false, say: "Please run /login", error: true });
    await expect(claude().answer("a mug", NEVER)).rejects.toThrow("Claude Code is not signed in. Open a terminal");
    await plan({ say: "You have reached your limit.", error: true });
    await expect(claude().answer("a mug", NEVER)).rejects.toThrow("It says: You have reached your limit.");
    await plan({});
    await expect(claude().answer("a mug", NEVER)).rejects.toThrow("ended without an answer");
    expect(await claudeCodeProblem([join(home, "missing")])).toContain("not installed");
  });

  it("is ended when it is called off", async () => {
    await plan({ hang: true });
    const stop = new AbortController();
    const answer = claude().answer("a mug", stop.signal);
    await vi.waitFor(async () => expect(await starts()).toHaveLength(1), { timeout: 10_000 });
    stop.abort(new Error("called off"));
    // It only rejects once the program is gone.
    await expect(answer).rejects.toThrow("called off");
  });
});

describe("who answers", () => {
  const openIt = async (file = createSecretMemory(), agentsFile = createSecretMemory()) => {
    const agents = await openAgentRegistry({ file: agentsFile });
    return { agents, file, agentsFile, helpers: await openTextHelpers({ agents, file, home, limits: LIMITS, mode: "live", command, clock: () => (now += 120_000) }) };
  };

  it("is BrowserNet until the owner chooses, and then an agent like any other", async () => {
    const { helpers, agents, file, agentsFile } = await openIt();
    expect(helpers.current()).toBeNull();
    expect(await helpers.list()).toEqual({ chosen: null, available: [{ id: "claude-code", name: "Claude Code", problem: null }] });
    expect((await helpers.choose("claude-code")).chosen).toBe("claude-code");
    const [agent] = agents.list();
    expect(agent).toMatchObject({ name: "Claude Code, by text", disconnectedAt: null });
    expect(helpers.current()).toMatchObject({ name: "Claude", agentId: agent?.id });

    const again = await openIt(file, agentsFile);
    expect(again.helpers.current()?.agentId).toBe(agent?.id);
    await again.helpers.choose(null);
    expect(again.helpers.current()).toBeNull();
    await again.helpers.choose("claude-code");
    expect(again.agents.list()).toHaveLength(1);
  });

  it("is BrowserNet again once the owner has disconnected the agent", async () => {
    const { helpers, agents } = await openIt();
    await helpers.choose("claude-code");
    const first = helpers.current()?.agentId ?? "";
    await agents.disconnect(first);
    expect(helpers.current()).toBeNull();
    expect((await helpers.list()).chosen).toBeNull();
    await helpers.choose("claude-code");
    expect(helpers.current()?.agentId).not.toBe(first);
  });

  it("stays as it is when the agent is not ready", async () => {
    await plan({ loggedIn: false });
    const { helpers, agents } = await openIt();
    expect(await helpers.choose("claude-code")).toMatchObject({ chosen: null, available: [{ problem: expect.stringContaining("not signed in") }] });
    expect(agents.list()).toEqual([]);
  });
});
