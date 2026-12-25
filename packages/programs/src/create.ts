import { constants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { AGENT_PROGRAM_IDS, type AgentProgramId } from "@browsernet/contracts";
import { createSecretFile } from "@browsernet/contracts/secret-file";
import { z } from "zod";
import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";
import { openClaw } from "./openclaw.ts";
import { openCode } from "./opencode.ts";
import { type Adapter, type AgentProgram, KEY, ProgramError, type Reply } from "./program.ts";
import { createRunner, isMissing, isNoProgram, type Runner } from "./run.ts";

const ADAPTERS: Record<AgentProgramId, Adapter> = { "claude-code": claudeCode, codex, opencode: openCode, openclaw: openClaw };

/** A conversation is sent along with every text in it, so a long one makes each answer slower and dearer. */
const MAX_TEXTS_PER_SESSION = 30;
const SESSION_IDLE_MS = 6 * 60 * 60_000;
const SessionSchema = z.object({ id: z.string().min(1).max(200), texts: z.number().int(), lastAt: z.number() });

export interface ProgramOptions {
  /** Where it keeps its files. Only the current user may read them. */
  home: string;
  /** What the program gets to see. It should hold no secrets of anything else. */
  env?: NodeJS.ProcessEnv;
  /** What to start. Only tests change it. */
  command?: string[];
  clock?: () => number;
}

function environmentFor({ variables }: Adapter, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Next.js wants one of its own variables in this type.
  return <NodeJS.ProcessEnv>Object.fromEntries(Object.entries(env).filter(([name]) => !variables.all.test(name) || variables.kept.test(name)));
}

type Variables = Readonly<Record<string, string | undefined>>;

/** The programs that are on this computer, in the order in which they are offered. */
export async function installedPrograms(env: Variables = process.env): Promise<AgentProgramId[]> {
  const folders = (env["PATH"] ?? "").split(delimiter).filter((folder) => folder !== "");
  const isThere = async (command: string): Promise<boolean> => (await Promise.all(folders.map((folder) => access(join(folder, command), constants.X_OK).then(() => true, () => false)))).includes(true);
  const found = await Promise.all(AGENT_PROGRAM_IDS.map(async (id) => ((await isThere(ADAPTERS[id].command)) ? [id] : [])));
  return found.flat();
}

export const programName = (id: AgentProgramId): string => ADAPTERS[id].name;

/** Every text starts the program anew, and it goes on with the conversation where it left off. */
export function createProgram(id: AgentProgramId, { home, env = process.env, command, clock = Date.now }: ProgramOptions): AgentProgram {
  const adapter = ADAPTERS[id];
  const own = environmentFor(adapter, env);
  const start = createRunner(command ?? [adapter.command], own);
  /** For whoever looks at the computer that it runs on. */
  let lastErrors = "";
  const run: Runner = async (args, options) => {
    // Version managers go by the folder, and what holds for the owner's project does not hold where the texts are answered.
    const finished = await start(args, { cwd: home, ...options });
    lastErrors = finished.stderr;
    // Shells and version managers end like this when something is missing that the program needs, such as Node.
    if (finished.code === 126 || finished.code === 127) throw doesNotStart(finished.stderr);
    return finished;
  };
  const folder = join(home, id);
  const sessions = createSecretFile(join(home, `${id}-session.json`));
  const notInstalled = `${adapter.name} is not installed on this computer. Get it at ${adapter.site}, sign in, and try again.`;

  function doesNotStart(said = ""): ProgramError {
    const reason = said.trim().split("\n").at(-1)?.slice(0, 200) ?? "";
    return new ProgramError(`${adapter.name} is on this computer, but it does not start from here${reason === "" ? "" : `: "${reason}"`}. Run ${adapter.command} in a terminal there to see why.`);
  }

  async function problem(): Promise<string | null> {
    try {
      await mkdir(home, { recursive: true, mode: 0o700 });
    } catch {
      return `BrowserNet cannot write to ${home}. Make room there, or give yourself access to it.`;
    }
    try {
      return await adapter.problem(run, own);
    } catch (error) {
      if (error instanceof ProgramError) return error.message;
      if (isNoProgram(error)) return doesNotStart().message;
      return isMissing(error) ? notInstalled : `${adapter.name} did not answer. Try again in a moment.`;
    }
  }

  return {
    id,
    name: adapter.name,
    problem,
    async answer(turn, connection, signal) {
      if (connection !== null && !KEY.test(connection.key)) throw new ProgramError("BrowserNet sent a key that cannot be one.");
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const last = SessionSchema.safeParse(await sessions.load()).data;
      const isOpen = last !== undefined && last.texts < MAX_TEXTS_PER_SESSION && clock() - last.lastAt < SESSION_IDLE_MS;
      const ask = (session: string | null): Promise<Reply | null> => adapter.ask({ turn, connection, session, folder, home, run, env: own, signal });
      let texts = isOpen ? last.texts : 0;
      try {
        let reply = await ask(isOpen ? last.id : null);
        if (reply === null && isOpen) {
          // The conversation is gone, for example because the owner cleared it.
          texts = 0;
          reply = await ask(null);
        }
        if (reply === null || reply.text.trim() === "") throw new ProgramError(`${adapter.name} ended without an answer. Open it once to see that it works, or update it.`, { details: lastErrors });
        await sessions.save({ id: reply.session, texts: texts + 1, lastAt: clock() });
        return reply.text;
      } catch (error) {
        if (signal.aborted) throw error;
        if (isMissing(error)) throw new ProgramError(notInstalled);
        // Being signed out is the usual reason, and programs word that in many ways.
        const reason = await problem();
        if (reason !== null) throw new ProgramError(reason, { details: error instanceof ProgramError ? error.details : "" });
        throw error;
      }
    },
  };
}
