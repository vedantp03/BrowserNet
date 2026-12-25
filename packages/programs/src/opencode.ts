import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { SHOPPING_TOOLS } from "@browsernet/contracts";
import { z } from "zod";
import { parseJson, parseLines, parseSettings } from "./json.ts";
import { type Adapter, ProgramError, saidInstead } from "./program.ts";
import type { Runner } from "./run.ts";

const CHECK_TIMEOUT_MS = 15_000;
const AGENT = "browsernet";
/** OpenCode's own service. Without a sign-in there it offers free models, and some of them learn from what they are told. */
const ZEN = "opencode";
/** It would read instructions from every folder above its own, and from Claude Code's. */
const WITHOUT = { OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_AUTOUPDATE: "1" };

/** Which AI it uses. The rest of the owner's settings could bring tools and instructions of their own. */
const TheirsSchema = z.object({
  model: z.string().optional(),
  small_model: z.string().optional(),
  provider: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  enabled_providers: z.array(z.string()).optional(),
  disabled_providers: z.array(z.string()).optional(),
});
type Theirs = z.infer<typeof TheirsSchema>;

const homeOf = (env: NodeJS.ProcessEnv): string => env["HOME"] ?? homedir();

/** From the files themselves, because OpenCode shows its settings without the keys in them. The later ones count more. */
async function theirSettings(env: NodeJS.ProcessEnv): Promise<Theirs> {
  const folders = [join(env["XDG_CONFIG_HOME"] ?? join(homeOf(env), ".config"), "opencode"), ...(env["OPENCODE_CONFIG_DIR"] ? [env["OPENCODE_CONFIG_DIR"]] : [])];
  const [usual = [], own = []] = folders.map((folder) => ["config.json", "opencode.json", "opencode.jsonc"].map((name) => join(folder, name)));
  let all: Theirs = {};
  for (const path of [...usual, ...(env["OPENCODE_CONFIG"] ? [env["OPENCODE_CONFIG"]] : []), ...own]) {
    const text = await readFile(path, "utf8").catch(() => null);
    if (text === null || text.trim() === "") continue;
    // A file that is named in there is looked for next to it.
    const found = parseSettings(TheirsSchema, text.replaceAll(/\{file:(?![~/])([^}]+)\}/g, (_, name: string) => `{file:${resolve(dirname(path), name)}}`));
    if (found === null) throw new ProgramError(`OpenCode's settings cannot be read. Look at ${path}, and try again.`);
    const provider = { ...all.provider, ...Object.fromEntries(Object.entries(found.provider ?? {}).map(([name, value]) => [name, { ...all.provider?.[name], ...value }])) };
    all = { ...all, ...found, provider };
  }
  return all;
}

/** Whether they have chosen OpenCode's own service. */
async function hasChosenZen({ model }: Theirs, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (model?.startsWith(`${ZEN}/`) === true || env["OPENCODE_API_KEY"]) return true;
  const signIns = await readFile(join(env["XDG_DATA_HOME"] ?? join(homeOf(env), ".local", "share"), "opencode", "auth.json"), "utf8").catch(() => "");
  return ZEN in (parseJson(z.record(z.string(), z.unknown()), signIns) ?? {});
}

/** Version 2 runs in a service that knows nothing of the limits that are set here. */
async function refuseOthers(run: Runner, signal: AbortSignal): Promise<void> {
  const { stdout } = await run(["--version"], { signal });
  const [, version, major] = /^\s*v?((\d+)\.\S+)\s*$/m.exec(stdout) ?? [];
  if (major === "1") return;
  throw new ProgramError(`This is ${version === undefined ? "an unknown version of OpenCode" : `OpenCode ${version}`}, and BrowserNet can only limit OpenCode 1 to shopping. Install that with: npm install -g opencode-ai@1, or let another agent answer.`);
}

/** In its settings, {env:...} and {file:...} stand for a variable and a file, wherever they are. The owner may use them, and what BrowserNet sends must not. */
const withoutNames = (value: unknown): string => JSON.stringify(value).replaceAll(/\{(?=\s*(?:env|file)\s*:)/gi, "\\u007b");
const entriesOf = (settings: object, write: (value: unknown) => string): string[] => Object.entries(settings).map(([name, value]) => `${JSON.stringify(name)}:${write(value)}`);

const EventSchema = z.union([
  z.object({ type: z.literal("text"), sessionID: z.string(), part: z.object({ text: z.string() }) }),
  z.object({ type: z.literal("error"), error: z.object({ name: z.string().optional(), data: z.object({ message: z.string() }).optional() }) }),
]);

export const openCode: Adapter = {
  name: "OpenCode",
  command: "opencode",
  site: "opencode.ai/v1/docs",
  variables: { all: /^OPENCODE_/, kept: /_API_KEY$|^OPENCODE_CONFIG(?:_DIR)?$/ },

  async problem(run, env) {
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
    await refuseOthers(run, signal);
    const { stdout } = await run(["models", "--pure"], { signal });
    const isZenFine = await hasChosenZen(await theirSettings(env), env);
    const models = stdout.split("\n").filter((line) => /^\S+\/\S+$/.test(line.trim()) && (isZenFine || !line.trim().startsWith(`${ZEN}/`)));
    return models.length > 0 ? null : "OpenCode has no AI of yours to use yet. Open a terminal, run: opencode auth login, and try again.";
  },

  async ask({ turn, connection, session, folder, home, run, env, signal }) {
    await refuseOthers(run, signal);
    const theirs = await theirSettings(env);
    const { disabled_providers: disabled = [], ...ai } = theirs;
    const permission = { "*": "deny", ...Object.fromEntries(SHOPPING_TOOLS.map((tool) => [`browsernet_${tool}`, "allow"])) };
    const ours = {
      disabled_providers: (await hasChosenZen(theirs, env)) ? disabled : [...disabled, ZEN],
      share: "disabled",
      autoupdate: false,
      permission,
      agent: { [AGENT]: { mode: "primary", prompt: turn.instructions, permission } },
      mcp: connection === null ? {} : { browsernet: { type: "remote", url: connection.mcpUrl, headers: { Authorization: `Bearer ${connection.key}` }, oauth: false } },
    };
    const config = `{${[...entriesOf(ai, JSON.stringify), ...entriesOf(ours, withoutNames)].join()}}`;
    const { stdout, stderr } = await run(
      ["run", "--pure", "--format", "json", "--agent", AGENT, "--title", "Shopping by text", "--dir", folder, ...(session === null ? [] : ["--session", session])],
      {
        cwd: folder,
        // With a folder of its own for settings, those of the owner are not read a second time.
        env: { XDG_CONFIG_HOME: join(home, "opencode-settings"), OPENCODE_CONFIG: "", OPENCODE_CONFIG_DIR: "", ...WITHOUT, OPENCODE_CONFIG_CONTENT: config },
        input: turn.text,
        signal,
      },
    );
    const events = parseLines(EventSchema, stdout);
    const last = events.findLast((event) => event.type === "text");
    const failure = events.findLast((event) => event.type === "error")?.error;
    if (last === undefined && failure !== undefined) throw saidInstead(failure.data?.message ?? failure.name ?? "something went wrong", stderr);
    return last === undefined ? null : { text: last.part.text, session: last.sessionID };
  },
};
