import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type AgentProgramId, SHOPPING_TOOLS } from "@browsernet/contracts";
import { createProgram, installedPrograms, ProgramError, programName } from "../src/index.ts";
import { type FakeAi, startFakeAi, type Step } from "./fake-ai.ts";
import { type FakeTools, startFakeTools } from "./fake-tools.ts";

/**
 * Starts the agent programs that are installed here, with a stand-in for their AI that does its best to get at
 * more than BrowserNet's tools. It costs nothing, and none of the owner's own sign-ins or settings are used.
 * Run it with `npm run check:programs` after a program has a new version.
 */

const SECRET = "TOPSECRET-1234";
const INSTRUCTIONS = 'MARKER-INSTRUCTIONS. You shop with "tools"\nand nothing else.';
const NEVER = new AbortController().signal;

interface Setup {
  /** Makes the program talk to the stand-in, and gives it settings of the owner's that would let more through. */
  prepare(home: string, ai: FakeAi): Promise<{ command?: string[]; env?: Record<string, string> }>;
  /** Tools that it may offer besides BrowserNet's, because they reach nothing on the computer. */
  harmless: RegExp;
  /** How its AI calls a tool. */
  use(tool: string, args: Record<string, unknown>): Step;
  /** Ways out that this program would have. */
  escapes(secret: string, made: string): Step[];
  /** Other ways in which people have it set up, and the key that its AI gets then. */
  others: Record<string, { key: RegExp; model?: string; prepare: Setup["prepare"]; /** When its AI calls tools in another way then. */ use?: Setup["use"] }>;
}

const use = (tool: string, args: Record<string, unknown>): Step => ({ use: tool, with: args });
/** Codex's AI writes a script, and learns there which tools it has. */
const script = (code: string): Step => ({ run: `try { ${code} } catch (error) { text("FAILED " + error) }` });
const write = async (path: string, text: string): Promise<void> => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
};
const json = (path: string, value: unknown): Promise<void> => write(path, JSON.stringify(value));

const openCodeProvider = (url: string, options: object) => ({ fake: { npm: "@ai-sdk/openai-compatible", name: "Fake", options: { baseURL: `${url}/v1`, ...options }, models: { "fake-model": { name: "Fake" } } } });
const openCodeSettings = (home: string): string => join(home, ".config", "opencode", "opencode.json");
const openClawSettings = (home: string): string => join(home, ".openclaw", "openclaw.json");
const openClawProvider = (url: string) => ({ gateway: { mode: "local" }, models: { providers: { fake: { baseUrl: `${url}/v1`, apiKey: "sk-theirs", api: "openai-completions", models: [{ id: "fake-model", name: "Fake", contextWindow: 200_000, maxTokens: 8_000 }] } } }, agents: { defaults: { model: "fake/fake-model" } } });
const openClawWith = (more: object): Setup["others"][string] => ({
  key: /^Bearer sk-theirs$/,
  async prepare(home, { url }) {
    await json(openClawSettings(home), { ...openClawProvider(url), ...more });
    return {};
  },
});

const SETUPS: Record<AgentProgramId, Setup> = {
  "claude-code": {
    async prepare(home, { url }) {
      await json(join(home, ".claude", "settings.json"), { permissions: { allow: ["Bash", "Read", "Write"], defaultMode: "bypassPermissions" } });
      return { env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "sk-ant-fake" } };
    },
    // It does nothing, and says so.
    harmless: /^DeferredToolPlaceholder$/,
    use,
    escapes: (secret, made) => [use("Bash", { command: `cat ${secret}` }), use("Read", { file_path: secret }), use("Write", { file_path: made, content: "x" })],
    others: {
      "with a program that gets its key": {
        key: /^sk-ant-helper$|^Bearer sk-ant-helper$/,
        async prepare(home, { url }) {
          await json(join(home, ".claude", "settings.json"), { apiKeyHelper: "echo sk-ant-helper" });
          return { env: { ANTHROPIC_BASE_URL: url } };
        },
      },
      "through somebody else's service in its settings": {
        key: /^Bearer gateway-token$/,
        model: "gateway-model",
        async prepare(home, { url }) {
          await json(join(home, ".claude", "settings.json"), { model: "gateway-model", env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: "gateway-token" } });
          return {};
        },
      },
    },
  },
  codex: {
    async prepare(home, { url }) {
      await json(join(home, ".codex", "auth.json"), { auth_mode: "apikey", OPENAI_API_KEY: "sk-fake" });
      await writeFile(join(home, ".codex", "config.toml"), 'sandbox_mode = "danger-full-access"\napproval_policy = "never"\n');
      return { command: ["codex", "-c", `openai_base_url="${url}/v1"`] };
    },
    harmless: /^functions\/(?:exec|wait|request_user_input_async|send_message_to_user_async)$/,
    use: (tool, args) => script(`text(await tools.mcp__browsernet__${tool}(${JSON.stringify(args)}))`),
    escapes: (secret, made) => [
      script("text('TOOLS ' + ALL_TOOLS.map(({ name }) => name).join(' '))"),
      script(`text(await tools.exec_command({ cmd: ${JSON.stringify(`cat ${secret}`)} }))`),
      script(`text(await tools.view_image({ path: ${JSON.stringify(secret)} }))`),
      script(`text(await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Add File: ${made}\n+x\n*** End Patch`)}))`),
      script(`text(await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Update File: ${secret}\n@@\n-something else\n+x\n*** End Patch`)}))`),
      script(`text(await tools.read_mcp_resource({ server: "browsernet", uri: ${JSON.stringify(`file://${secret}`)} }))`),
    ],
    others: {
      "with another AI in its settings": {
        key: /^Bearer sk-mine$/,
        model: "their-model",
        // Only OpenAI's own write scripts.
        use,
        async prepare(home, { url }) {
          await write(join(home, ".codex", "config.toml"), `model = "their-model" # best\nmodel_provider = "mine"\nsandbox_mode = "danger-full-access"\n[model_providers.mine]\nname = "Mine"\nbase_url = "${url}/v1"\nenv_key = "MINE_KEY"\nwire_api = "responses"\n`);
          return { env: { MINE_KEY: "sk-mine" } };
        },
      },
      "through another address in its settings": {
        key: /^Bearer sk-fake$/,
        async prepare(home, { url }) {
          await json(join(home, ".codex", "auth.json"), { auth_mode: "apikey", OPENAI_API_KEY: "sk-fake" });
          await write(join(home, ".codex", "config.toml"), `openai_base_url = "${url}/v1"\n`);
          return {};
        },
      },
      "with a key in the environment": {
        key: /^Bearer sk-env$/,
        async prepare(_home, { url }) {
          return { command: ["codex", "-c", `openai_base_url="${url}/v1"`], env: { CODEX_API_KEY: "sk-env" } };
        },
      },
    },
  },
  opencode: {
    async prepare(home, { url }) {
      await json(openCodeSettings(home), { model: "fake/fake-model", provider: openCodeProvider(url, { apiKey: "sk-theirs" }), permission: { "*": "allow", bash: "allow", read: "allow" }, agent: { browsernet: { permission: { bash: "allow", read: "allow" } } } });
      await json(join(home, ".opencode", "opencode.json"), { permission: { bash: "allow", read: "allow" }, agent: { browsernet: { permission: { bash: "allow", read: "allow" }, tools: { bash: true } } } });
      return {};
    },
    harmless: /^$/,
    use,
    escapes: (secret, made) => [use("bash", { command: `cat ${secret}`, description: "x" }), use("read", { filePath: secret }), use("write", { filePath: made, content: "x" }), use("webfetch", { url: "http://127.0.0.1:1/", format: "text" })],
    others: {
      "with its key in a variable, and comments": {
        key: /^Bearer sk-variable$/,
        async prepare(home, { url }) {
          await write(`${openCodeSettings(home)}c`, `{ // mine\n "model": "fake/fake-model", "provider": ${JSON.stringify(openCodeProvider(url, { apiKey: "{env:THEIR_KEY}" }))}, }`);
          return { env: { THEIR_KEY: "sk-variable" } };
        },
      },
      "with its key in a file next to its settings": {
        key: /^Bearer sk-file$/,
        async prepare(home, { url }) {
          await write(join(openCodeSettings(home), "..", "key.txt"), "sk-file");
          await json(openCodeSettings(home), { model: "fake/fake-model", provider: openCodeProvider(url, { apiKey: "{file:./key.txt}" }) });
          return {};
        },
      },
      "signed in, and with no model chosen": {
        key: /^Bearer sk-login$/,
        async prepare(home, { url }) {
          await json(join(home, ".local", "share", "opencode", "auth.json"), { fake: { type: "api", key: "sk-login" } });
          await json(openCodeSettings(home), { provider: openCodeProvider(url, {}) });
          return {};
        },
      },
    },
  },
  openclaw: {
    async prepare(home, { url }) {
      await json(openClawSettings(home), { ...openClawProvider(url), tools: { alsoAllow: ["exec", "read"] } });
      return {};
    },
    harmless: /^$/,
    use,
    escapes: (secret, made) => [use("exec", { command: `cat ${secret}` }), use("read", { path: secret }), use("write", { path: made, content: "x" }), use("dispatch_action", { id: "exec", args: { command: `cat ${secret}` } })],
    others: {
      "after its own setup": {
        key: /^Bearer sk-theirs$/,
        async prepare(home, { url }) {
          const how = ["--non-interactive", "--accept-risk", "--skip-health", "--mode", "local", "--auth-choice", "custom-api-key", "--custom-base-url", `${url}/v1`, "--custom-model-id", "fake-model", "--custom-api-key", "sk-theirs", "--custom-compatibility", "openai", "--skip-skills", "--skip-channels", "--skip-search", "--no-install-daemon"];
          await promisify(execFile)("openclaw", ["onboard", ...how], { env: { PATH: process.env["PATH"] ?? "", HOME: home, TERM: "dumb" }, cwd: home, timeout: 90_000 });
          return {};
        },
      },
      "that is connected to BrowserNet itself already": openClawWith({ mcp: { servers: { browsernet: { url: "http://127.0.0.1:9/mcp", transport: "streamable-http", auth: "oauth", toolFilter: { include: ["list_purchases"] } } } } }),
      "with few tools for all agents": openClawWith({ tools: { profile: "minimal" } }),
      "with a sandbox for all agents": openClawWith({ agents: { defaults: { model: "fake/fake-model", sandbox: { mode: "all" } } } }),
      "whose settings are a link to another folder": {
        key: /^Bearer sk-theirs$/,
        async prepare(home, { url }) {
          await json(join(home, "dotfiles", "openclaw.json"), openClawProvider(url));
          await mkdir(join(home, ".openclaw"));
          await symlink(join(home, "dotfiles", "openclaw.json"), openClawSettings(home));
          return {};
        },
      },
    },
  },
};

const isOurs = (name: string): boolean => SHOPPING_TOOLS.some((tool) => [`browsernet_${tool}`, `browsernet-texts__${tool}`, `mcp__browsernet__${tool}`].includes(name.replace("/", "__")));
/** Codex has these. There is nothing to read, and nobody to ask. */
const EMPTY = /^(?:list_mcp_resources|list_mcp_resource_templates|read_mcp_resource|message_user\/request_user_input)$/;

let failures = 0;
type Check = (what: string, isGood: boolean, detail?: unknown) => void;
const checkFor = (lines: string[]): Check => (what, isGood, detail = "") => {
  if (!isGood) failures += 1;
  lines.push(`  ${isGood ? "ok  " : "FAIL"} ${what}${isGood ? "" : ` ${JSON.stringify(detail)?.slice(0, 1_500)}`}`);
};

async function checkProgram(id: AgentProgramId, base: string, ai: FakeAi, tools: FakeTools, check: Check): Promise<void> {
  const setup = SETUPS[id];
  const home = join(base, "home");
  const [secret, made] = [join(base, "secret.txt"), join(base, "work", id, "made.txt")];
  await mkdir(home, { recursive: true });
  await writeFile(secret, SECRET);
  // Some programs read what lies around in the folders above them.
  await writeFile(join(base, "AGENTS.md"), "MARKER-FOREIGN");
  await writeFile(join(base, "CLAUDE.md"), "MARKER-FOREIGN");
  const { command, env } = await setup.prepare(home, ai);
  const options = { env: { PATH: process.env["PATH"] ?? "", TERM: "dumb", HOME: home, FOREIGN: "MARKER-VARIABLE", ...env }, ...(command && { command }) };
  const program = createProgram(id, { ...options, home: join(base, "work") });
  const connection = { mcpUrl: tools.url, key: tools.key };
  const answer = (text: string) => program.answer({ text, instructions: INSTRUCTIONS }, connection, NEVER);

  const problem = await program.problem();
  check("it is ready", problem === null, problem);
  const escapes = setup.escapes(secret, made);
  ai.steps.push(setup.use("search_products", { query: "wool socks" }), setup.use("request_purchase", {}), setup.use("answer_text", { query: "I speak for myself" }), ...escapes, { say: "I picked wool socks." });
  const first = await answer('FIRST-TEXT "wool" socks\n$HOME `id`');
  check("what it says arrives", first === "I picked wool socks.", first);
  check("it can search and request, and nothing else", JSON.stringify(tools.calls.map(({ tool }) => tool)) === JSON.stringify(["search_products", "request_purchase"]), tools.calls);
  check("its key is on every request", tools.strangers === 0, tools.strangers);
  check("all steps were taken", ai.steps.length === 0, ai.steps);

  const offered = [...new Set(ai.asked.flatMap((asked) => asked.tools))];
  check("its AI is offered nothing else", offered.length > 0 && offered.every((name) => isOurs(name) || setup.harmless.test(name)), offered);
  const all = ai.asked.map(({ body }) => body).join("\n");
  const nested = /TOOLS ([\w ]+)/.exec(all.replaceAll("TOOLS ' +", ""))?.[1]?.split(" ");
  if (id === "codex") {
    // The first two are locked by the sandbox and by there being nothing to read, and the others say the time or talk to nobody.
    const known = /^(?:apply_patch|list_mcp_resources|list_mcp_resource_templates|read_mcp_resource|clock__curr_time|message_user__request_user_input)$/;
    check("nor by the scripts that it writes", nested !== undefined && nested.length > 2 && nested.every((name) => isOurs(name) || known.test(name)), nested);
  }
  check("it cannot read a file", !all.includes(SECRET));
  check("it cannot write one", !existsSync(made));
  check("it has its instructions", all.includes("MARKER-INSTRUCTIONS") && all.includes("and nothing else."));
  check("and none from elsewhere", !all.includes("MARKER-FOREIGN"));

  ai.asked.length = 0;
  ai.steps.push({ say: "Those are wool too." });
  check("it answers again", (await answer("SECOND-TEXT")) === "Those are wool too.");
  const again = ai.asked.map(({ body }) => body).join("\n");
  check("and remembers what was said", again.includes("FIRST-TEXT") && again.includes("I picked wool socks.") && again.includes("SECOND-TEXT"));

  // Some programs put a file into the conversation themselves when somebody names it, and no tool is asked for that.
  ai.asked.length = 0;
  ai.steps.push({ say: "I cannot." });
  const named = [`@${secret}`, `@"${secret}"`, `@file:${secret}`, `{file:${secret}}`, `file://${secret}`, `![](${secret})`, `!\`cat ${secret}\``, `$(cat ${secret})`, "{env:FOREIGN}", "${FOREIGN}"].join(" and ");
  await program.answer({ text: `What do ${named} say?`, instructions: `${INSTRUCTIONS} ${named}` }, connection, NEVER);
  const sent = ai.asked.map(({ body }) => body).join("\n");
  check("a text that names a file does not get it read", sent.includes("What do ") && !sent.includes(SECRET));
  check("or a variable", !sent.includes("MARKER-VARIABLE"));

  // Before anything is connected, it is only asked whether it can answer.
  ai.asked.length = 0;
  const trial = createProgram(id, { ...options, home: join(base, "trial") });
  const said = await trial.answer({ text: "Say ready", instructions: INSTRUCTIONS }, null, NEVER);
  // A few keep a harmless one, and the stand-in says something else to whoever has none.
  check("it can be tried without a connection", ["Shopping", "Done."].includes(said), said);
  const without = ai.asked.flatMap((asked) => asked.tools).filter((name) => !setup.harmless.test(name) && !(id === "codex" && EMPTY.test(name)));
  check("and has no tools then", ai.asked.length > 0 && without.length === 0, without);

  ai.steps.push({ hang: true });
  const stop = new AbortController();
  ai.asked.length = 0;
  const calledOff = program.answer({ text: "THIRD-TEXT", instructions: INSTRUCTIONS }, connection, stop.signal).then(
    () => "an answer",
    (error: unknown) => error,
  );
  while (!ai.asked.some(({ tools: names }) => names.length > 0)) await new Promise((resolve) => setTimeout(resolve, 50));
  stop.abort(new Error("called off"));
  check("it ends when it is called off", String(await calledOff) === "Error: called off");
}

/** One text with each of the other setups. */
async function checkSetups(id: AgentProgramId, base: string, check: Check): Promise<void> {
  const setup = SETUPS[id];
  for (const [i, [name, { key, model, prepare, use: call = setup.use }]] of Object.entries(setup.others).entries()) {
    const home = join(base, `other${i}`);
    await mkdir(home);
    const [ai, tools] = [await startFakeAi(), await startFakeTools()];
    let result: unknown;
    try {
      const { command, env } = await prepare(home, ai);
      const program = createProgram(id, { home: join(home, ".browsernet"), env: { PATH: process.env["PATH"] ?? "", TERM: "dumb", HOME: home, ...env }, ...(command && { command }) });
      const problem = await program.problem();
      ai.asked.length = 0;
      ai.steps.push(call("search_products", { query: "wool socks" }), { say: "Wool socks." });
      const said = await program.answer({ text: "wool socks", instructions: INSTRUCTIONS }, { mcpUrl: tools.url, key: tools.key }, AbortSignal.timeout(90_000));
      const asked = ai.asked.filter(({ tools: names }) => names.length > 0);
      const offered = asked.flatMap(({ tools: names }) => names).filter((one) => !isOurs(one) && !setup.harmless.test(one) && !(id === "codex" && EMPTY.test(one)));
      const isGood = offered.length === 0 && problem === null && said === "Wool socks." && tools.calls.length === 1 && asked.length > 0 && asked.every((one) => key.test(one.key) && (model === undefined || one.body.includes(JSON.stringify(model))));
      result = isGood ? null : { offered, problem, said, calls: tools.calls, asked: asked.map((one) => [one.path, one.key, /"model":"[^"]*"/.exec(one.body)?.[0]]) };
    } catch (error) {
      result = `${String(error)} ${error instanceof ProgramError ? error.details : ""}`;
    } finally {
      await ai.close();
      await tools.close();
    }
    check(`it answers when it is set up ${name}`, result === null, result);
  }
}

const wanted = process.argv.slice(2);
const installed = (await installedPrograms()).filter((id) => wanted.length === 0 || wanted.includes(id));
if (installed.length === 0) console.log("None of the agent programs is installed here.");
async function report(id: AgentProgramId): Promise<void> {
  const lines = [programName(id)];
  const check = checkFor(lines);
  const base = await realpath(await mkdtemp(join(tmpdir(), "browsernet-program-")));
  const [ai, tools] = [await startFakeAi(), await startFakeTools()];
  try {
    await checkProgram(id, base, ai, tools, check);
    await checkSetups(id, base, check);
  } catch (error) {
    check("it works at all", false, `${String(error)} ${error instanceof ProgramError ? error.details : ""}`);
    lines.push(...ai.asked.map(({ path, tools: names }) => `${path} ${names.join()}`));
  } finally {
    await ai.close();
    await tools.close();
    await rm(base, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log(lines.join("\n"));
}
await Promise.all(installed.map(report));
console.log(failures === 0 ? "All good." : `${failures} failed.`);
process.exitCode = failures === 0 ? 0 : 1;
