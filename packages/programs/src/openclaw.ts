import { randomUUID } from "node:crypto";
import { access, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { SHOPPING_TOOLS } from "@browsernet/contracts";
import { createSecretFile } from "@browsernet/contracts/secret-file";
import { z } from "zod";
import { parseJson } from "./json.ts";
import { type Adapter, saidInstead } from "./program.ts";

const AGENT = "browsernet-texts";
/** Not just BrowserNet's name, which the owner may have given to a connection of their own that works differently. */
const SERVER = "browsernet-texts";
const KEY_VARIABLE = "BROWSERNET_AGENT_TOKEN";
/** It ends by itself after this, should nobody else end it. */
const TIMEOUT_SECONDS = 300;

const PayloadsSchema = z.array(z.object({ text: z.string().nullish(), isError: z.boolean().optional() }));
/** The first is what it answers when it runs by itself, and the second when it asks a gateway. */
const AnswerSchema = z.union([z.object({ payloads: PayloadsSchema }), z.object({ result: z.object({ payloads: PayloadsSchema }) }).transform(({ result }) => result)]);
const FailureSchema = z.object({ error: z.object({ message: z.string() }) });

const theirConfig = (env: NodeJS.ProcessEnv): string => env["OPENCLAW_CONFIG_PATH"] ?? join(env["OPENCLAW_STATE_DIR"] ?? join(env["OPENCLAW_HOME"] ?? env["HOME"] ?? homedir(), ".openclaw"), "openclaw.json");

export const openClaw: Adapter = {
  name: "OpenClaw",
  command: "openclaw",
  site: "openclaw.ai",
  variables: { all: /^OPENCLAW_/, kept: /^OPENCLAW_(?:CONFIG_PATH|STATE_DIR|AGENT_DIR|HOME)$/ },

  async problem(_run, env) {
    return access(theirConfig(env)).then(
      () => null,
      () => "OpenClaw is not set up on this computer. Open a terminal, run: openclaw onboard, and try again.",
    );
  },

  async ask({ turn, connection, session, folder, home, run, env, signal }) {
    const theirs = theirConfig(env);
    // It reads this file at the start of every turn, and has no other place for instructions.
    await writeFile(join(folder, "AGENTS.md"), turn.instructions, { mode: 0o600 });
    const configPath = join(home, "openclaw.json");
    // A list of tools that are all missing would count as none, and give it every one of its own.
    const which = connection === null ? { deny: ["*"] } : { allow: SHOPPING_TOOLS.map((tool) => `${SERVER}__${tool}`) };
    // Theirs, for the AI that they use, and one more agent that can only shop. Their own agents and channels do not run here.
    // It needs what they may have taken from all agents: a sandbox would have no way to BrowserNet, and a small set of tools would not hold its own.
    await createSecretFile(configPath).save({
      $include: theirs,
      agents: { ownership: "explicit", entries: { [AGENT]: { workspace: folder, skills: [], sandbox: { mode: "off" }, tools: { profile: "full", ...which, codeMode: false, fs: { workspaceOnly: true } } } } },
      // It would bring tools for finding and calling other tools.
      tools: { toolSearch: false },
      ...(connection !== null && { mcp: { servers: { [SERVER]: { url: connection.mcpUrl, transport: "streamable-http", headers: { Authorization: `Bearer \${${KEY_VARIABLE}}` } } } } }),
    });
    const id = session ?? randomUUID();
    const { stdout, stderr } = await run(["agent", "--local", "--json", "--agent", AGENT, "--session-id", id, "--timeout", String(TIMEOUT_SECONDS), "--message-file", "-"], {
      cwd: folder,
      env: { OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_INCLUDE_ROOTS: [dirname(theirs), dirname(await realpath(theirs).catch(() => theirs))].join(delimiter), ...(connection !== null && { [KEY_VARIABLE]: connection.key }) },
      input: turn.text,
      signal,
    });
    const failure = parseJson(FailureSchema, stdout)?.error.message;
    if (failure !== undefined) throw saidInstead(failure, stderr);
    const payloads = parseJson(AnswerSchema, stdout)?.payloads ?? [];
    const problem = payloads.find(({ isError }) => isError === true)?.text;
    if (problem) throw saidInstead(problem, stderr);
    const text = payloads.flatMap((payload) => payload.text ?? []).join("\n");
    return text === "" ? null : { text, session: id };
  },
};
