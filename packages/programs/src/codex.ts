import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { SHOPPING_TOOLS } from "@browsernet/contracts";
import { z } from "zod";
import { parseLines } from "./json.ts";
import { type Adapter, ProgramError, saidInstead } from "./program.ts";
import type { Runner } from "./run.ts";

const CHECK_TIMEOUT_MS = 15_000;
const KEY_VARIABLE = "BROWSERNET_AGENT_TOKEN";
/**
 * Codex keeps its tools behind features, and new versions bring new ones. So everything that is on gets switched
 * off, except for what it needs to run at all. A name that it does not know would keep it from starting.
 */
const KEPT_FEATURES = new Set(["code_mode_host", "enable_request_compression", "system_proxy_fallback", "unbounded_connection_retries"]);

const EventSchema = z.union([
  z.object({ type: z.literal("thread.started"), thread_id: z.string() }),
  z.object({ type: z.literal("item.completed"), item: z.object({ type: z.literal("agent_message"), text: z.string() }) }),
  z.object({ type: z.literal("turn.failed"), error: z.object({ message: z.string() }) }),
]);

/** As a value in Codex's configuration, which is TOML. Its strings escape like those of JSON, except for this one character. */
const toml = (value: string | readonly string[]): string => JSON.stringify(value).replaceAll("\u007f", "\\u007f");

/** Where it finds its AI and its sign-in. */
const WHICH_AI = /^(?:model|model_provider|openai_base_url|chatgpt_base_url|cli_auth_credentials_store|model_providers\..+)$/;
/** A key that stands in the settings themselves. On a command line, every program on this computer could read it. */
const HOLDS_KEY = /\.(?:experimental_bearer_token|http_headers(?:\..+)?)$/;

interface Theirs {
  /** Values as they stand in the file, in TOML. */
  settings: Record<string, string>;
  /** Whether it uses an AI that Codex's own sign-in is not for. */
  isElsewhere: boolean;
  problem: string | null;
}

/** The owner's settings are not used, because they could bring tools along. Only which AI they have chosen is. */
async function theirSettings(env: NodeJS.ProcessEnv): Promise<Theirs> {
  const path = join(env["CODEX_HOME"] ?? join(env["HOME"] ?? homedir(), ".codex"), "config.toml");
  const settings: Record<string, string> = {};
  let table = "";
  for (const line of (await readFile(path, "utf8").catch(() => "")).split("\n")) {
    const header = /^\s*\[+([^[\]]+)\]+\s*(?:#.*)?$/.exec(line)?.[1];
    if (header !== undefined) table = `${header.trim()}.`;
    const [, key, value] = /^\s*([\w-]+)\s*=\s*(.*\S)\s*$/.exec(line) ?? [];
    if (header === undefined && key !== undefined && value !== undefined && WHICH_AI.test(table + key)) settings[table + key] = value;
  }
  const provider = /^["'](.+?)["']/.exec(settings["model_provider"] ?? "")?.[1] ?? "openai";
  const isElsewhere = provider !== "openai";
  const used = Object.entries(settings).filter(([name]) => !name.startsWith("model_providers.") || (isElsewhere && name.startsWith(`model_providers.${provider}.`)));
  const holdsKey = used.some(([name]) => HOLDS_KEY.test(name));
  const variable = /^["'](.+?)["']/.exec(settings[`model_providers.${provider}.env_key`] ?? "")?.[1];
  const isMissing = isElsewhere && variable !== undefined && !env[variable];
  return {
    // Its own choice is right for a chat, unless somebody else's service knows no other model.
    settings: Object.fromEntries(used.filter(([name]) => name !== "model" || isElsewhere || settings["openai_base_url"] !== undefined)),
    isElsewhere,
    problem: holdsKey ? `Codex has the key for ${JSON.stringify(provider)} in its settings, where BrowserNet cannot use it safely. Put the key into a variable, name that as env_key in ${path}, and try again.` : isMissing ? `Codex takes its key for ${JSON.stringify(provider)} from the variable ${variable}, which is not set here.` : null,
  };
}

async function switchedOff(run: Runner, signal: AbortSignal): Promise<string[]> {
  const { code, stdout } = await run(["features", "list"], { signal });
  const features = stdout.split("\n").flatMap((line) => {
    const [, name = "", stage = "", state = ""] = /^(\w+)\s+(\S.*?)\s+(true|false)$/.exec(line.trim()) ?? [];
    return name === "" ? [] : [{ name, stage, isOn: state === "true" }];
  });
  // Starting it anyway would leave it with a shell.
  if (code !== 0 || !features.some(({ name }) => name === "shell_tool")) throw new ProgramError("This version of Codex cannot be limited to shopping. Update Codex, and try again.");
  return features.filter(({ name, stage, isOn }) => isOn && stage !== "removed" && !KEPT_FEATURES.has(name)).flatMap(({ name }) => ["--disable", name]);
}

export const codex: Adapter = {
  name: "Codex",
  command: "codex",
  site: "openai.com/codex",
  variables: { all: /^CODEX_/, kept: /^CODEX_(?:HOME|API_KEY|ACCESS_TOKEN)$/ },

  async problem(run, env) {
    const { isElsewhere, problem } = await theirSettings(env);
    if (problem !== null || isElsewhere || env["CODEX_API_KEY"]) return problem;
    const { code } = await run(["login", "status"], { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    return code === 0 ? null : "Codex is not signed in. Open a terminal, run: codex login, and try again.";
  },

  async ask({ turn, connection, session, folder, run, env, signal }) {
    const theirs = await theirSettings(env);
    if (theirs.problem !== null) throw new ProgramError(theirs.problem);
    const settings = {
      ...theirs.settings,
      // Second and third locks behind the features: it may not write or run anything, and nobody is there to allow it.
      sandbox_mode: toml("read-only"),
      approval_policy: toml("never"),
      model_reasoning_effort: toml("low"),
      developer_instructions: toml(turn.instructions),
      project_doc_max_bytes: "0",
      "skills.include_instructions": "false",
      ...(connection !== null && {
        "mcp_servers.browsernet.url": toml(connection.mcpUrl),
        "mcp_servers.browsernet.bearer_token_env_var": toml(KEY_VARIABLE),
        "mcp_servers.browsernet.enabled_tools": toml(SHOPPING_TOOLS),
        "mcp_servers.browsernet.default_tools_approval_mode": toml("approve"),
        "mcp_servers.browsernet.required": "true",
      }),
    };
    const { stdout, stderr } = await run(
      [
        "exec",
        // A conversation keeps this from its start.
        ...(session === null ? ["--no-subagents"] : ["resume"]),
        "--json",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "--ignore-rules",
        "--web-search", "disabled",
        ...(await switchedOff(run, signal)),
        ...Object.entries(settings).flatMap(([name, value]) => ["-c", `${name}=${value}`]),
        ...(session === null ? [] : [session]),
        "-",
      ],
      { cwd: folder, env: connection === null ? {} : { [KEY_VARIABLE]: connection.key }, input: turn.text, signal },
    );
    const events = parseLines(EventSchema, stdout);
    const thread = events.find((event) => event.type === "thread.started")?.thread_id;
    const said = events.findLast((event) => event.type === "item.completed")?.item.text;
    const failure = events.findLast((event) => event.type === "turn.failed")?.error.message;
    if (failure !== undefined) throw saidInstead(failure, stderr);
    return thread === undefined || said === undefined ? null : { text: said, session: thread };
  },
};
