import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_PROGRAM_IDS, type AgentProgramId } from "@browsernet/contracts";
import { z } from "zod";

/** What a stand-in does when it is started for a text. */
export interface Plan {
  /** Tools that it calls first. */
  calls?: { tool: string; args: Record<string, unknown> }[];
  /** What it says in the end. Nothing when left out. */
  say?: string;
  /** It says that as an error. */
  isError?: boolean;
  /** It never ends by itself. */
  hangs?: boolean;
  /** It does not know any earlier conversation. */
  isGone?: boolean;
  /** Claude Code still takes a key from its environment. */
  isSignedOut?: boolean;
  /** What OpenCode lists. */
  models?: string;
}

const StartSchema = z.object({
  args: z.array(z.string()),
  input: z.string(),
  cwd: z.string(),
  env: z.record(z.string(), z.string()),
  /** The conversation that it was told to go on with. */
  resumed: z.string().nullable(),
  session: z.string(),
  instructions: z.string(),
  /** Null without tools. */
  mcp: z.object({ url: z.string(), key: z.string() }).nullable(),
  results: z.array(z.string()),
  pid: z.number(),
});
export type Start = z.infer<typeof StartSchema>;

/**
 * One script for all four. It finds its instructions, the address of the tools and the key where the real
 * program would, and answers in the form that the real one has. `real-programs.ts` checks the real ones.
 */
const SCRIPT = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
const [, self, ...args] = process.argv;
const [name, here, env] = [basename(self), dirname(self), process.env];
const plans = JSON.parse(readFileSync(join(here, "plan.json"), "utf8"));
const plan = plans[name] ?? plans;
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const setting = (key) => { const found = args.find((arg) => arg.startsWith(key + "=")); return found === undefined ? null : JSON.parse(found.slice(key.length + 1)); };
const bearer = (server) => server === undefined ? null : ({ url: server.url, key: (server.headers.Authorization ?? "").replace("Bearer ", "").replace(/^\\$\\{(\\w+)\\}$/, (_, variable) => env[variable] ?? "") });
const print = (value) => console.log(JSON.stringify(value));

if (name === "claude" && args[0] === "auth") print({ loggedIn: !plan.isSignedOut || env.ANTHROPIC_API_KEY !== undefined });
else if (name === "codex" && args[0] === "login") process.exitCode = plan.isSignedOut ? 1 : 0;
else if (name === "codex" && args[0] === "features") console.log("apps      stable   true\\ncode_mode_host stable true\\nold_thing  removed  true\\nshell_tool  stable  true\\nshiny_new_tool under development true\\nsleeping  stable false");
else if (name === "opencode" && args[0] === "models") console.log(plan.models ?? (plan.isSignedOut ? "" : "fake/fake-model"));
else if (name === "opencode" && args[0] === "--version") console.log("1.19.6");
else {
  const input = readFileSync(0, "utf8");
  const seen = {
    claude: () => ({ resumed: after("--resume"), session: after("--resume") ?? after("--session-id"), instructions: after("--system-prompt"), mcp: bearer(JSON.parse(readFileSync(after("--mcp-config"), "utf8")).mcpServers.browsernet) }),
    codex: () => { const resumed = args[1] === "resume" ? args.at(-2) : null; return { resumed, session: resumed ?? randomUUID(), instructions: setting("developer_instructions"), mcp: setting("mcp_servers.browsernet.url") === null ? null : { url: setting("mcp_servers.browsernet.url"), key: env[setting("mcp_servers.browsernet.bearer_token_env_var")] } }; },
    opencode: () => { const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT); const resumed = after("--session"); return { resumed, session: resumed ?? "ses_" + randomUUID(), instructions: config.agent[after("--agent")].prompt, mcp: bearer(config.mcp.browsernet) }; },
    openclaw: () => { const config = JSON.parse(readFileSync(env.OPENCLAW_CONFIG_PATH, "utf8")); const session = after("--session-id"); const marker = join(process.cwd(), "known-" + session); const isKnown = existsSync(marker); appendFileSync(marker, "x"); return { resumed: isKnown ? session : null, session, instructions: readFileSync("AGENTS.md", "utf8"), mcp: bearer(config.mcp?.servers["browsernet-texts"]) }; },
  }[name]();
  const results = [];
  if (!(plan.isGone && seen.resumed !== null)) {
    for (const { tool, args: given } of (seen.mcp && plan.calls) ?? []) {
      const response = await fetch(seen.mcp.url, { method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json", authorization: "Bearer " + seen.mcp.key }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: given } }) });
      results.push(await response.text());
    }
  }
  appendFileSync(join(here, "starts-" + name + ".jsonl"), JSON.stringify({ args, input, cwd: process.cwd(), env: { ...env }, results, pid: process.pid, ...seen }) + "\\n");
  if (plan.hangs) setInterval(() => undefined, 1000);
  else if (plan.isGone && seen.resumed !== null) process.exitCode = 1;
  else if (plan.say !== undefined) {
    const { say, isError = false } = plan;
    if (name === "claude") print({ type: "result", is_error: isError, result: say });
    if (name === "codex") { print({ type: "thread.started", thread_id: seen.session }); print({ type: "item.completed", item: { type: "agent_message", text: "One moment." } }); print(isError ? { type: "turn.failed", error: { message: say } } : { type: "item.completed", item: { type: "agent_message", text: say } }); }
    if (name === "opencode") { if (isError) print({ type: "error", error: { name: "APIError", data: { message: say } } }); else { print({ type: "text", sessionID: seen.session, part: { type: "text", text: "One moment." } }); print({ type: "text", sessionID: seen.session, part: { type: "text", text: say } }); } }
    if (name === "openclaw") print(isError ? { ok: false, error: { message: say } } : { payloads: [{ text: say, mediaUrl: null }], meta: {} });
  }
}
`;

export const COMMANDS: Record<AgentProgramId, string> = { "claude-code": "claude", codex: "codex", opencode: "opencode", openclaw: "openclaw" };

export interface FakePrograms {
  /** To be put on the PATH. */
  folder: string;
  command(id: AgentProgramId): string[];
  /** What all of them do from now on. */
  plan(plan: Plan): Promise<void>;
  starts(id: AgentProgramId): Promise<Start[]>;
}

export async function installFakePrograms(folder: string, ids: readonly AgentProgramId[] = AGENT_PROGRAM_IDS): Promise<FakePrograms> {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "package.json"), '{"type":"module"}');
  // What opens a page in the browser. The real one would do that to whoever runs the tests.
  for (const command of ["open", "xdg-open"]) await writeFile(join(folder, command), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const id of ids) {
    await writeFile(join(folder, COMMANDS[id]), SCRIPT);
    await chmod(join(folder, COMMANDS[id]), 0o755);
  }
  const plan = (what: Plan): Promise<void> => writeFile(join(folder, "plan.json"), JSON.stringify(what));
  await plan({ say: "Here you go." });
  return {
    folder,
    command: (id) => [join(folder, COMMANDS[id])],
    plan,
    async starts(id) {
      const text = await readFile(join(folder, `starts-${COMMANDS[id]}.jsonl`), "utf8").catch(() => "");
      return text.split("\n").filter(Boolean).map((line) => StartSchema.parse(JSON.parse(line)));
    },
  };
}
