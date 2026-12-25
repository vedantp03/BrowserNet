import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, truncate } from "node:fs/promises";
import type { Server } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { AGENT_PROGRAM_IDS, type AgentProgramId, AgentProgramIdSchema, BY_TEXT, folderFor } from "@browsernet/contracts";
import { type AgentProgram, createProgram, installedPrograms, ProgramError, programName, type ProgramOptions } from "@browsernet/programs";
import { z } from "zod";
import { type Account, openAccount } from "./account.ts";
import { type Background, createBackground, lastingEnvironment, lastingNode, NoBackground } from "./background.ts";
import { listen } from "./listen.ts";
import { type BrowserNet, createBrowserNet, pause, Refused } from "./network.ts";
import { askTheOther, beTheOnlyOne } from "./only-one.ts";
import { plainLine } from "./plain.ts";
import { revoke, SignedOut, signIn, type Tokens, Unreachable } from "./sign-in.ts";

const OLDEST_NODE = 22;
const NOT_WRITABLE = new Set(["EACCES", "EPERM", "EROFS", "ENOSPC"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const names = new Intl.ListFormat("en-US", { type: "disjunction" }).format(AGENT_PROGRAM_IDS.map(programName));

/** In which the one in the background has to have reached BrowserNet. */
const READY_WITHIN_MS = 30_000;
const LOOK_AGAIN_MS = 200;
const MAX_LOG_BYTES = 256 * 1024;
const LAST_LINES = 5;
/** In which an agent has to give its first answer. */
const TRIAL_MS = 120_000;
/** In which one that was stopped has to be gone, and one that was started has to say so. */
const CHANGED_WITHIN_MS = 5_000;
/** For clearing up at BrowserNet after the owner has left. */
const LEAVING_MS = 5_000;
const NEVER = new AbortController().signal;
const TRIAL = "This is only a test of whether you can answer. Use no tools. Reply with this one word: ready";

const helpFor = (command: string): string => `Lets your own agent answer the texts that you send to BrowserNet.

  ${command} --stay          start it, and keep it running in the background
  ${command} --stop          stop it there
  ${command}                 only for as long as this window is open
  ${command} --agent codex   choose the agent: ${AGENT_PROGRAM_IDS.join(", ")}
  ${command} --sign-out      stop it, disconnect it, and forget the sign-in

With --stay it also starts again when you log in. It answers whenever this computer is awake.

It starts your agent once for each text, signed in as you. The agent gets BrowserNet's tools for shopping
and nothing else: it cannot read your files or run anything, and it can never approve a purchase.`;

export interface RunOptions {
  args: string[];
  /** The BrowserNet that this program came from. */
  defaultUrl: string | null;
  /** This program itself. The background gets a copy, because people clear up their folders. */
  file: string;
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

/** What one in the background tells the others on this computer. One in a window only says null. */
const DoingSchema = z.object({ agent: z.string(), state: z.enum(["starting", "answering", "not_chosen"]) }).nullable();
type Doing = z.infer<typeof DoingSchema>;

function readDoing(said: string | null): Doing {
  try {
    return said === null ? null : DoingSchema.parse(JSON.parse(said));
  } catch {
    return null;
  }
}

/** As somebody can type it. */
function typed(path: string): string {
  const isPlain = /^[\w./-]+$/.test(path);
  const home = `${homedir()}/`;
  if (isPlain) return path.startsWith(home) ? `~/${path.slice(home.length)}` : path;
  return `'${path.replaceAll("'", `'\\''`)}'`;
}

async function letGo(server: Server): Promise<void> {
  server.close();
  await once(server, "close");
}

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

/** The owner has ended this sign-in, or another computer has taken over. */
const isOver = (error: unknown): boolean => error instanceof SignedOut || error instanceof Refused;

/** Resolves with the exit code. */
export async function run({ args, defaultUrl, file, env, signal, say = print, open = openInBrowser, input = process.stdin, output = process.stdout, program: overrides }: RunOptions): Promise<number> {
  const isAsking = input.isTTY === true;
  const ask = (question: string, until: AbortSignal): Promise<string> => askIn(input, output, question, until);
  let answering: string | null = null;
  // It is started from somewhere else later on.
  const folder = resolve(env["BROWSERNET_AGENT_HOME"] ?? join(env["HOME"] ?? homedir(), ".browsernet"));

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

  /** What this does at one BrowserNet. Several can be used from one computer, and each has files of its own. */
  function at(url: string, wanted: string | undefined, background: Background | null) {
    const name = folderFor(url);
    const home = join(folder, name);
    const mcpUrl = `${url}/mcp`;
    const [copy, log] = [join(home, "agent.mjs"), join(home, "agent.log")];
    const openHere = (): Promise<Account> =>
      openAccount(join(home, "account.json"), url, signal, () => say(`This cannot write to ${folder}. It goes on for now, but once you stop it, you will have to connect your agent again. Make room there or give yourself access to it.`));
    /** The copy, because it stays there when people clear up, and because each BrowserNet has one of its own. */
    const command = `node ${typed(copy)}`;
    const netFor = (account: Account, tell = say): BrowserNet => createBrowserNet({ mcpUrl, key: account.key, onTrouble: () => tell("BrowserNet cannot be reached. Trying again until it can."), onReturn: () => tell("BrowserNet can be reached again.") });

    /** Whether something has just been started in the background, which takes a moment to say so. */
    let isStarting = false;

    /** Looks at the one in the background until it is as wanted or the time is over, and resolves with what it saw last. */
    async function watch(isWanted: (doing: Doing) => boolean, withinMs: number, until: AbortSignal = NEVER): Promise<Doing> {
      for (const end = Date.now() + withinMs; ; await pause(LOOK_AGAIN_MS, until)) {
        const doing = readDoing(await askTheOther(folder, name));
        if (isWanted(doing) || Date.now() >= end) return doing;
      }
    }
    /** What goes on once this has ended, for somebody who leaves. */
    async function goesOn(): Promise<string | null> {
      const doing = await watch((found) => found !== null, isStarting ? CHANGED_WITHIN_MS : 0);
      return doing === null ? null : `${doing.agent} runs in the background. To stop that too: ${command} --stop`;
    }

    /** Nothing is kept or replaced by this. */
    async function askOwner({ name: agent }: AgentProgram): Promise<Tokens> {
      const tokens = await signIn({
        url,
        appName: `${agent}${BY_TEXT}`,
        show(address) {
          say(`\nA BrowserNet page opens in your browser. Choose Connect there.\nIf no page opens, go to this address yourself:\n\n${address}\n`);
          open(address);
        },
        pasted: (until, isAgain) => (isAsking ? ask(isAgain ? "That is not the address of that page. It begins with http://127.0.0.1. Paste it here: " : "If your browser is on another device, it ends on a page that does not load. Paste that page's address here: ", until) : new Promise(() => undefined)),
        signal,
      });
      say("");
      return tokens;
    }
    /** Another agent is another name to the owner, so it asks for itself. */
    const isSignedInAs = (account: Account, id: AgentProgramId): boolean => account.saved()?.program === id && account.saved()?.tokens !== null;

    /** Two of them would use up each other's sign-in, so nothing here touches that without this. */
    async function takeOver(tell: () => Doing): Promise<Server> {
      const only = await beTheOnlyOne(folder, name, () => JSON.stringify(tell()));
      if (only !== null) return only;
      await refuseWindows();
      throw new Stop(`It is running in the background on this computer already. To stop it there: ${command} --stop`);
    }
    async function refuseWindows(): Promise<void> {
      const said = await askTheOther(folder, name);
      if (said !== null && readDoing(said) === null) throw new Stop("It is already running on this computer, in another window. To let another agent answer, stop it there with Ctrl+C first.");
    }

    async function inThisWindow(): Promise<never> {
      const only = await takeOver(() => null);
      try {
        const account = await openHere();
        const id = await choose(wanted, account.saved()?.program ?? null);
        const program = createProgram(id, { home, env, ...overrides });
        const problem = await program.problem();
        if (problem !== null) throw new Stop(problem);
        for (let isSignedIn = isSignedInAs(account, id); ; isSignedIn = false) {
          if (!isSignedIn) await account.adopt(id, await askOwner(program));
          answering = program.name;
          try {
            await listen({ net: netFor(account), program, mcpUrl, key: () => account.key(false), say, textsPage: `${url}/texts`, goesOn: "It does as long as this window is open and this computer is awake.", signal });
          } catch (error) {
            signal.throwIfAborted();
            if (!isOver(error)) throw error;
            if (!isAsking) throw new Stop("This agent is not connected any more, or it answers from another computer now. Run this again to connect it here.");
            say("This agent is not connected any more, or it answers from another computer now.");
            await ask("Press Enter to connect it here, or Ctrl+C to stop. ", signal);
          }
        }
      } finally {
        only.close();
      }
    }

    /** Makes sure that BrowserNet takes the sign-in, because nobody could be asked in the background. */
    async function makeSure(account: Account, program: AgentProgram, isNew: boolean): Promise<void> {
      try {
        // A text that waits already is handed out again to the one in the background.
        await netFor(account).next({ isFirst: true, workingOn: null }, signal);
      } catch (error) {
        if (!isOver(error)) throw error;
        if (isNew) throw new Stop("BrowserNet has ended this sign-in right away. Run this again.");
        await account.adopt(program.id, await askOwner(program));
        await makeSure(account, program, true);
      }
    }

    /**
     * The background has no window, and may lack what the owner's shell sets. Nothing but an answer shows that all
     * of it is there, and it comes before anything that the owner has is replaced.
     */
    async function tryOnce(id: AgentProgramId, lasting: Record<string, string>): Promise<void> {
      const place = await mkdtemp(join(home, "trial-"));
      const program = createProgram(id, { home: place, env: lasting, ...overrides });
      say(`Trying ${program.name} once. This can take a moment.`);
      const timeout = AbortSignal.timeout(TRIAL_MS);
      try {
        await program.answer({ text: TRIAL, instructions: TRIAL }, null, AbortSignal.any([signal, timeout]));
      } catch (error) {
        signal.throwIfAborted();
        const reason = timeout.aborted ? "It took too long." : error instanceof ProgramError ? error.message : null;
        if (reason === null) throw error;
        throw new Stop(`${program.name} did not answer when it was tried just now, so nothing was changed. ${reason}\nA key that is only set in this window does not reach the background. Once ${program.name} can answer, run this again.`);
      } finally {
        await rm(place, { recursive: true, force: true });
      }
    }

    /** What the background is started from. All that can go wrong here goes wrong before anything that the owner has is replaced. */
    async function keepCopy(): Promise<void> {
      const draft = `${copy}.new`;
      try {
        await copyFile(file, draft);
        await chmod(draft, 0o600);
        // The one from before is whole until this moment.
        await rename(draft, copy);
      } finally {
        await rm(draft, { force: true });
      }
      // Otherwise the system makes it, for everybody to read.
      await appendFile(log, "", { mode: 0o600 });
    }

    /** Null when this computer does not keep anything running. */
    async function stay(): Promise<number | null> {
      if (background === null) return null;
      await refuseWindows();
      await mkdir(home, { recursive: true, mode: 0o700 });
      const before = await openHere();
      const id = await choose(wanted, before.saved()?.program ?? null);
      const { env: found, leftOut } = await lastingEnvironment(env);
      const lasting = { ...found, ...(env["BROWSERNET_AGENT_HOME"] !== undefined && { BROWSERNET_AGENT_HOME: folder }) };
      const program = createProgram(id, { home, env: lasting, ...overrides });
      const problem = await program.problem();
      if (problem !== null) {
        const isOnlyHere = (await createProgram(id, { home, env, ...overrides }).problem()) === null;
        throw new Stop(isOnlyHere ? `${program.name} works in this window, but not in the background, because it signs in with something that is only set here. Open ${program.name}, sign in there, and run this again. Or leave out --stay, and keep this window open.` : problem);
      }
      if (leftOut.length > 0) say(`${leftOut.join(" and ")} may hold a password, so ${leftOut.length === 1 ? "it is" : "they are"} not used in the background, where it would end up in a file.`);
      await tryOnce(id, lasting);
      await keepCopy();
      // The one from before goes on answering while the owner decides.
      const isNew = !isSignedInAs(before, id);
      let unused = isNew ? await askOwner(program) : null;
      const wasThere = await background.pause();
      let isPrepared = false;
      try {
        if ((await watch((doing) => doing === null, CHANGED_WITHIN_MS)) !== null) throw new Stop(`This computer did not let the one from before be stopped, so that one goes on.${isNew ? ` Choose who answers your texts on ${url}/texts` : ""}`);
        const only = await takeOver(() => null);
        try {
          // The one from before may have renewed it until just now.
          const account = await openHere();
          if (unused !== null) await account.adopt(id, unused);
          unused = null;
          await makeSure(account, program, isNew);
        } finally {
          await letGo(only);
        }
        isPrepared = true;
      } finally {
        // The owner would go on seeing it, and nobody could use it.
        if (unused !== null) await revoke(url, unused, AbortSignal.timeout(LEAVING_MS)).catch(() => undefined);
        if (wasThere && !isPrepared) {
          await background.resume().catch(() => undefined);
          isStarting = true;
          if ((await goesOn()) === null) say(`What ran in the background before is stopped. To start it again: ${command} --stay`);
        }
      }
      const { size: old } = await stat(log);
      try {
        await background.start({ command: [await lastingNode(lasting, home), copy, "--background", "--url", url], env: lasting, folder: home, log });
        isStarting = true;
      } catch (error) {
        if (!(error instanceof NoBackground)) throw error;
        say(`This computer does not keep it running in the background${error.message === "" ? "" : ` ("${error.message}")`}, so it answers from this window.`);
        return null;
      }
      const state = (await watch((doing) => doing !== null && doing.state !== "starting", READY_WITHIN_MS, signal))?.state;
      if (state === "answering") {
        const notice = process.platform === "darwin" ? " If your Mac says that node can run in the background, that is this." : "";
        const linger = process.platform === "linux" && env["SSH_CONNECTION"] !== undefined ? "\nTo have it go on after you have logged out of this computer, also run this once: loginctl enable-linger" : "";
        say(`Done. ${program.name} answers your texts from now on, also after a restart, whenever this computer is awake and you are logged in. You can close this window.${notice}${linger}\n\nTo stop it: ${command} --stop`);
        return 0;
      }
      if (state === "not_chosen") {
        say(`It runs in the background now, but you have chosen that ${program.name} does not answer your texts. To have it answer, choose it on ${url}/texts\n\nTo stop it: ${command} --stop`);
        return 0;
      }
      const written = await readFile(log).catch(() => Buffer.alloc(0));
      // Only what is new, unless it has begun a new one.
      const lines = written.subarray(written.length >= old ? old : 0).toString("utf8").trim().split("\n").slice(-LAST_LINES).join("\n");
      say(`It was started in the background, but does not answer yet.${lines === "" ? "" : ` It says:\n\n${lines}`}\n\nWhat it says is in ${log}. To stop it: ${command} --stop`);
      return 1;
    }

    /** What the system starts. Nobody sees it, so it asks nothing, and waits out all that may get better. */
    async function inBackground(): Promise<number> {
      let state: NonNullable<Doing>["state"] = "starting";
      const tell = (line: string): void => say(`${new Date().toISOString()} ${line}`);
      // Whoever starts this has it open, and goes on at the new end.
      if ((await stat(log).then(({ size }) => size, () => 0)) > MAX_LOG_BYTES) await truncate(log);
      const only = await takeOver(() => ({ agent: answering ?? "Your agent", state }));
      try {
        const account = await openHere();
        const saved = account.saved();
        if (saved === null) throw new SignedOut("BrowserNet has ended this sign-in.");
        const program = createProgram(saved.program, { home, env, ...overrides });
        answering = program.name;
        return await listen({ net: netFor(account, tell), program, mcpUrl, key: () => account.key(false), say: tell, textsPage: `${url}/texts`, goesOn: "It does whenever this computer is awake.", onReached: (isChosen) => void (state = isChosen ? "answering" : "not_chosen"), signal });
      } catch (error) {
        // Whoever stops it for good tells the system so. After anything else it has to come back, and only does when this is no success.
        if (signal.aborted) return 1;
        if (!isOver(error)) throw error;
        tell("This agent is not connected any more, or it answers from another computer now. This does not start again by itself.");
        await background?.leave();
        return 0;
      } finally {
        only.close();
      }
    }

    /** Resolves with whether there was one. */
    async function end(): Promise<boolean> {
      const wasThere = (await background?.stop()) ?? false;
      if ((await watch((doing) => doing === null, CHANGED_WITHIN_MS)) !== null) {
        throw new Stop(`This computer did not let it be stopped, so it still answers your texts. It does not start again once you have restarted the computer. To end it right now, disconnect your agent on ${url}/connections`);
      }
      return wasThere;
    }

    async function signOut(): Promise<number> {
      const wasThere = await end();
      const account = await openHere();
      const tokens = account.saved()?.tokens ?? null;
      try {
        if (tokens !== null) await revoke(url, tokens, signal);
      } catch (error) {
        if (!(error instanceof Unreachable)) throw error;
        throw new Stop(`${wasThere ? "It is stopped, but " : ""}BrowserNet cannot be reached, so your agent is still connected there. Run this again later, or disconnect it on ${url}/connections`);
      }
      await account.forget();
      // With the conversations, and with files that hold keys for the agent.
      await rm(home, { recursive: true, force: true });
      say(tokens === null ? "It was not signed in." : "Signed out. It does not answer your texts any more.");
      return 0;
    }

    async function stop(): Promise<number> {
      say((await end()) ? `Stopped. Your agent does not answer your texts until you start it again: ${command} --stay` : "It was not running in the background.");
      return 0;
    }

    return { inThisWindow, stay, inBackground, signOut, stop, goesOn };
  }

  const HELP = helpFor(`node ${typed(file)}`);
  let here: ReturnType<typeof at> | null = null;
  try {
    if (Number.parseInt(process.versions.node, 10) < OLDEST_NODE) throw new Stop(`This needs Node ${OLDEST_NODE} or newer, and this is ${process.versions.node}. Get it at nodejs.org.`);
    if (process.platform === "win32") throw new Stop("This runs on macOS and Linux. On Windows, run it inside WSL, where your agent has to be installed too.");
    let values: Partial<Record<"agent" | "url", string>> & Partial<Record<"stay" | "stop" | "background" | "sign-out" | "help", boolean>>;
    try {
      const yes = { type: "boolean" } as const;
      ({ values } = parseArgs({ args, options: { agent: { type: "string" }, url: { type: "string" }, stay: yes, stop: yes, background: yes, "sign-out": yes, help: { ...yes, short: "h" } } }));
    } catch (error) {
      throw new Stop(`${error instanceof Error ? error.message : "That is no option of this program."}\n\n${HELP}`);
    }
    if (values.help === true) {
      say(HELP);
      return 0;
    }
    const url = readUrl(values.url ?? defaultUrl);
    here = at(url, values.agent, createBackground({ name: folderFor(url), env }));
    if (values["sign-out"] === true) return await here.signOut();
    if (values.stop === true) return await here.stop();
    if (values.background === true) return await here.inBackground();
    return (values.stay === true ? await here.stay() : null) ?? (await here.inThisWindow());
  } catch (error) {
    if (signal.aborted || error instanceof Left) {
      const rest = answering === null ? ((await here?.goesOn()) ?? null) : null;
      say(rest !== null ? `\nThis setup is stopped. ${rest}` : answering === null ? "\nStopped." : `\nStopped. ${answering} does not answer your texts until you start this again.`);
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
