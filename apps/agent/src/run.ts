import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { AGENT_PROGRAM_IDS, type AgentProgramId, AgentProgramIdSchema, BY_TEXT } from "@browsernet/contracts";
import { createProgram, installedPrograms, programName, type ProgramOptions } from "@browsernet/programs";
import { openAccount } from "./account.ts";
import { listen } from "./listen.ts";
import { createBrowserNet, Refused } from "./network.ts";
import { beTheOnlyOne } from "./only-one.ts";
import { plainLine } from "./plain.ts";
import { revoke, SignedOut, Unreachable } from "./sign-in.ts";

const OLDEST_NODE = 22;
const NOT_WRITABLE = new Set(["EACCES", "EPERM", "EROFS", "ENOSPC"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const names = new Intl.ListFormat("en-US", { type: "disjunction" }).format(AGENT_PROGRAM_IDS.map(programName));

const HELP = `Lets your own agent answer the texts that you send to BrowserNet.

  node ~/browsernet-agent.mjs                 start, and sign in the first time
  node ~/browsernet-agent.mjs --agent codex   choose the agent: ${AGENT_PROGRAM_IDS.join(", ")}
  node ~/browsernet-agent.mjs --sign-out      disconnect it, and forget the sign-in

It answers for as long as it runs. Stop it with Ctrl+C.

It starts your agent once for each text, signed in as you. The agent gets BrowserNet's tools for shopping
and nothing else: it cannot read your files or run anything, and it can never approve a purchase.`;

export interface RunOptions {
  args: string[];
  /** The BrowserNet that this program came from. */
  defaultUrl: string | null;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  say?: (line: string) => void;
  /** Opens the owner's browser. */
  open?: (address: string) => void;
  input?: NodeJS.ReadableStream & { isTTY?: boolean };
  output?: NodeJS.WritableStream;
  /** Only tests set it. */
  program?: Pick<ProgramOptions, "command">;
}

const print = (line: string): void => console.log(plainLine(line));

/** For the owner. Nothing went wrong inside. */
class Stop extends Error {}
/** The owner has ended a question with Ctrl+C or Ctrl+D. */
class Left extends Error {}

/** Holds the terminal only while the question is open, because Ctrl+C does not end the program as long as something does. */
async function askIn(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, question: string, signal: AbortSignal): Promise<string> {
  const lines = createInterface({ input, output });
  try {
    return await new Promise<string>((resolve, reject) => {
      const leave = (): void => reject(new Left());
      lines.once("SIGINT", leave).once("close", leave);
      lines.question(question, { signal }).then(resolve, reject);
    });
  } finally {
    lines.close();
  }
}

function openInBrowser(address: string): void {
  const command = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(command, [address], { stdio: "ignore", detached: true });
  // Without a browser, they still have the address.
  child.on("error", () => undefined);
  child.unref();
}

function readUrl(raw: string | null): string {
  const url = raw === null ? null : URL.parse(raw);
  if (url === null) throw new Stop("Say which BrowserNet to use, such as: --url https://browsernet.example");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) throw new Stop("The address of BrowserNet has to begin with https://");
  return url.origin;
}

/** Resolves with the exit code. */
export async function run({ args, defaultUrl, env, signal, say = print, open = openInBrowser, input = process.stdin, output = process.stdout, program: overrides }: RunOptions): Promise<number> {
  const isAsking = input.isTTY === true;
  const ask = (question: string, until: AbortSignal): Promise<string> => askIn(input, output, question, until);
  let answering: string | null = null;
  const folder = env["BROWSERNET_AGENT_HOME"] ?? join(env["HOME"] ?? homedir(), ".browsernet");

  async function choose(wanted: string | undefined, last: AgentProgramId | null): Promise<AgentProgramId> {
    if (wanted !== undefined) {
      const { data } = AgentProgramIdSchema.safeParse(wanted);
      if (data === undefined) throw new Stop(`There is no agent called ${JSON.stringify(wanted)} here. Choose one of these: ${AGENT_PROGRAM_IDS.join(", ")}.`);
      return data;
    }
    const installed = await installedPrograms(env);
    const [only, second] = installed;
    if (only === undefined) throw new Stop(`No agent that this can start was found on this computer. Install ${names}, sign in there, and run this again.`);
    if (second === undefined) return only;
    const usual = last !== null && installed.includes(last) ? last : null;
    if (!isAsking) {
      if (usual !== null) return usual;
      throw new Stop(`There are several agents on this computer. Say which one, such as: --agent ${only}`);
    }
    say(`Which agent should answer your texts?\n${installed.map((id, i) => `  ${i + 1}  ${programName(id)}`).join("\n")}`);
    for (;;) {
      const typed = (await ask(usual === null ? "Number: " : `Number, or Enter for ${programName(usual)} as last time: `, signal)).trim();
      if (typed === "" && usual !== null) return usual;
      const chosen = /^\d$/.test(typed) ? installed[Number(typed) - 1] : undefined;
      if (chosen !== undefined) return chosen;
      say(`Type a number from 1 to ${installed.length}.`);
    }
  }

  try {
    if (Number.parseInt(process.versions.node, 10) < OLDEST_NODE) throw new Stop(`This needs Node ${OLDEST_NODE} or newer, and this is ${process.versions.node}. Get it at nodejs.org.`);
    if (process.platform === "win32") throw new Stop("This runs on macOS and Linux. On Windows, run it inside WSL, where your agent has to be installed too.");
    let values: { agent?: string | undefined; url?: string | undefined; "sign-out"?: boolean | undefined; help?: boolean | undefined };
    try {
      ({ values } = parseArgs({ args, options: { agent: { type: "string" }, url: { type: "string" }, "sign-out": { type: "boolean" }, help: { type: "boolean", short: "h" } } }));
    } catch (error) {
      throw new Stop(`${error instanceof Error ? error.message : "That is no option of this program."}\n\n${HELP}`);
    }
    if (values.help === true) {
      say(HELP);
      return 0;
    }
    const url = readUrl(values.url ?? defaultUrl);
    const name = new URL(url).host.replaceAll(/[^\w.-]/g, "_");
    const home = join(folder, name);
    const account = await openAccount(join(home, "account.json"), url, signal, () => say(`This cannot write to ${folder}. It goes on for now, but once you stop it, you will have to connect your agent again. Make room there or give yourself access to it.`));
    if (values["sign-out"] === true) {
      const tokens = account.saved()?.tokens ?? null;
      if (tokens !== null) await revoke(url, tokens, signal);
      await account.forget();
      say(tokens === null ? "It was not signed in." : "Signed out. It does not answer your texts any more.");
      return 0;
    }

    const only = await beTheOnlyOne(folder, name);
    if (only === null) throw new Stop("It is already running on this computer, in another window. To let another agent answer, stop it there with Ctrl+C first.");
    try {
      const last = account.saved();
      const id = await choose(values.agent, last?.program ?? null);
      const program = createProgram(id, { home, env, ...overrides });
      const problem = await program.problem();
      if (problem !== null) throw new Stop(problem);

      const mcpUrl = `${url}/mcp`;
      // Another agent is another name to the owner, so it asks for itself.
      let isSignedIn = last?.program === id && last.tokens !== null;
      for (;;) {
        if (!isSignedIn) {
          await account.signIn(id, {
            url,
            appName: `${program.name}${BY_TEXT}`,
            show(address) {
              say(`\nA BrowserNet page opens in your browser. Choose Connect there.\nIf no page opens, go to this address yourself:\n\n${address}\n`);
              open(address);
            },
            pasted: (until, isAgain) => (isAsking ? ask(isAgain ? "That is not the address of that page. It begins with http://127.0.0.1. Paste it here: " : "If your browser is on another device, it ends on a page that does not load. Paste that page's address here: ", until) : new Promise(() => undefined)),
            signal,
          });
          say("");
        }
        const net = createBrowserNet({ mcpUrl, key: account.key, onTrouble: () => say("BrowserNet cannot be reached. Trying again until it can."), onReturn: () => say("BrowserNet can be reached again.") });
        answering = program.name;
        try {
          await listen({ net, program, mcpUrl, key: () => account.key(false), say, textsPage: `${url}/texts`, signal });
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof SignedOut || error instanceof Refused)) throw error;
          if (!isAsking) throw new Stop("This agent is not connected any more, or it answers from another computer now. Run this again to connect it here.");
          say("This agent is not connected any more, or it answers from another computer now.");
          await ask("Press Enter to connect it here, or Ctrl+C to stop. ", signal);
          isSignedIn = false;
        }
      }
    } finally {
      only.close();
    }
  } catch (error) {
    if (signal.aborted || error instanceof Left) {
      say(answering === null ? "\nStopped." : `\nStopped. ${answering} does not answer your texts until you start this again.`);
      return 0;
    }
    if (error instanceof Error && "code" in error && typeof error.code === "string" && NOT_WRITABLE.has(error.code)) {
      say(`This cannot write to ${folder}, where it keeps its sign-in. Make room there or give yourself access to it, or set BROWSERNET_AGENT_HOME to another folder.`);
      return 1;
    }
    if (!(error instanceof Stop || error instanceof SignedOut || error instanceof Unreachable)) throw error;
    say(error.message);
    return 1;
  }
}
