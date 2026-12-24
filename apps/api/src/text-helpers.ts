import { AGENT_PROGRAM_IDS, AgentNameSchema, type AgentProgramId, AgentProgramIdSchema, type AppInfo, BY_TEXT, type TextHelperChooser, type TextHelperOption, type TextHelpers, type TextTurns } from "@browsernet/contracts";
import type { SecretFile } from "@browsernet/contracts/secret-file";
import { type AgentProgram, createProgram, installedPrograms, ProgramError, programName, shopperInstructions } from "@browsernet/programs";
import { HELPER_TIMEOUT_MS, HelperError, type TextHelper } from "@browsernet/texting";
import { z } from "zod";
import type { AgentRegistry } from "./agents.ts";
import { withoutSecrets } from "./settings.ts";
import { createTextTurns, isReplaced } from "./text-turns.ts";

/** The page that shows it is loaded again with every text. */
const CHECK_TTL_MS = 60_000;

/** The agent that a program connects as. The registry only keeps a hash of the key. */
const ConnectedAsSchema = z.object({ id: z.string(), key: z.string() });
const StateSchema = z.object({ chosen: z.string().nullable(), programs: z.partialRecord(AgentProgramIdSchema, ConnectedAsSchema) });
type State = z.infer<typeof StateSchema>;
/** From when Claude Code was the only one. */
const EarlierSchema = z.object({ chosen: z.literal("claude-code").nullable(), agent: ConnectedAsSchema.nullable() }).transform(({ chosen, agent }): State => ({ chosen, programs: agent === null ? {} : { "claude-code": agent } }));

export interface TextHelperOptions {
  agents: AgentRegistry;
  file: SecretFile;
  /** Where the programs on this computer keep their files. Null when none may be started here. */
  home: string | null;
  limits: { perPurchase: number; currency: string };
  mode: AppInfo["mode"];
  /** What to start for a program instead of looking for it. Only tests set it. */
  commands?: Partial<Record<AgentProgramId, string[]>>;
  clock?: () => number;
}

export interface TextHelperRegistry extends TextHelperChooser {
  current(): TextHelper | null;
  /** For the agents that come for the texts by themselves. */
  turns: TextTurns;
  /** Programs that are started here can connect from now on. */
  open(mcpUrl: string): void;
  /** The owner has let this agent answer when it signed in. */
  welcome(agentId: string): Promise<void>;
  /** This agent is not connected any more. Should it connect again, that does not bring it the texts back. Resolves with whether it was the one that answered. */
  forget(agentId: string): Promise<boolean>;
}

/** The agent that a choice stands for. */
const agentIn = ({ chosen, programs }: State): string | null => {
  const programId = AgentProgramIdSchema.safeParse(chosen).data;
  return programId === undefined ? chosen : (programs[programId]?.id ?? null);
};

/** What stands in front of everything that it says. */
export const spokenName = (name: string): string => (name.endsWith(BY_TEXT) ? name.slice(0, -BY_TEXT.length) : name);

/** Remembers which of the owner's agents answers their texts, and gets the texts to it. */
export async function openTextHelpers({ agents, file, home, limits, mode, commands, clock = Date.now }: TextHelperOptions): Promise<TextHelperRegistry> {
  let state: State = z.union([StateSchema, EarlierSchema]).safeParse(await file.load()).data ?? { chosen: null, programs: {} };
  let announce: (url: string) => void = () => undefined;
  const mcpUrl = new Promise<string>((resolve) => (announce = resolve));
  const instructions = shopperInstructions({ limits, mode });

  /** Ends what a program on this computer still works on. */
  let replaced = new AbortController();
  let lastChange: Promise<unknown> = Promise.resolve();
  /** One after the other, and nothing takes effect that would be gone after a restart. */
  function change(update: (now: State) => State): Promise<void> {
    const changed = lastChange.then(async () => {
      const next = update(state);
      if (next === state) return;
      await file.save(next);
      const isSame = next.chosen === state.chosen;
      state = next;
      if (isSame) return;
      replaced.abort(isReplaced());
      replaced = new AbortController();
      turns.refresh();
    });
    lastChange = changed.catch(() => undefined);
    return changed;
  }

  const programs = new Map<AgentProgramId, AgentProgram>();
  function programOf(id: AgentProgramId): AgentProgram | null {
    if (home === null) return null;
    const known = programs.get(id) ?? createProgram(id, { home, env: withoutSecrets(process.env), ...(commands?.[id] && { command: commands[id] }), clock });
    programs.set(id, known);
    return known;
  }

  const connected = () => agents.list().filter(({ disconnectedAt }) => disconnectedAt === null);
  const isConnected = (id: string): boolean => connected().some((agent) => agent.id === id);
  const turns = createTextTurns({ isChosen: (agentId) => state.chosen === agentId && isConnected(agentId), instructions, answerMs: HELPER_TIMEOUT_MS, clock });

  /** Null as well once the owner has disconnected it on the Connections page. */
  function current(): TextHelper | null {
    const { chosen } = state;
    if (chosen === null) return null;
    const programId = AgentProgramIdSchema.safeParse(chosen).data;
    if (programId === undefined) {
      const agent = connected().find(({ id }) => id === chosen);
      return agent === undefined ? null : { name: spokenName(agent.name), agentId: agent.id, answer: (text, signal) => turns.ask(agent.id, text, signal) };
    }
    const [program, as] = [programOf(programId), state.programs[programId]];
    if (program === null || as === undefined || !isConnected(as.id)) return null;
    return {
      name: program.name,
      agentId: as.id,
      async answer(text, signal) {
        try {
          return await program.answer({ text, instructions }, { mcpUrl: await mcpUrl, key: as.key }, AbortSignal.any([signal, replaced.signal]));
        } catch (error) {
          if (!(error instanceof ProgramError)) throw error;
          throw error.said === null ? new HelperError(error.message) : new HelperError(error.said, { isTheirs: true });
        }
      },
    };
  }

  const checked = new Map<AgentProgramId, { at: number; problem: Promise<string | null> }>();
  function check(id: AgentProgramId, isFresh: boolean): Promise<string | null> {
    const last = checked.get(id);
    if (!isFresh && last !== undefined && clock() - last.at <= CHECK_TTL_MS) return last.problem;
    const problem = programOf(id)?.problem() ?? Promise.resolve(null);
    checked.set(id, { at: clock(), problem });
    return problem;
  }

  async function list(fresh: AgentProgramId | null = null): Promise<TextHelpers> {
    const chosen = current() === null ? null : state.chosen;
    const here = home === null ? [] : commands === undefined ? await installedPrograms() : AGENT_PROGRAM_IDS.filter((id) => commands[id] !== undefined);
    const own = new Set(Object.values(state.programs).map(({ id }) => id));
    const startable = await Promise.all(here.map(async (id): Promise<TextHelperOption> => ({ id, name: programName(id), kind: "program", problem: await check(id, fresh === id), isListening: true })));
    const others = connected().filter(({ id }) => !own.has(id)).map(({ id, name }): TextHelperOption => ({ id, name, kind: "agent", problem: null, isListening: turns.isListening(id) }));
    return { chosen, available: [...startable, ...others.toSorted((a, b) => Number(b.isListening) - Number(a.isListening))] };
  }

  // BrowserNet may have stopped between the two halves of a disconnect.
  await change((now) => {
    const agentId = agentIn(now);
    return agentId === null || isConnected(agentId) ? now : { ...now, chosen: null };
  });

  async function choose(id: string | null): Promise<TextHelpers> {
    const programId = AgentProgramIdSchema.safeParse(id).data ?? null;
    const before = await list(programId);
    if (id !== null && before.available.find((option) => option.id === id)?.problem !== null) return before;
    if (programId !== null) {
      const known = state.programs[programId];
      if (known === undefined || !isConnected(known.id)) {
        const { agent, key } = await agents.createKey(AgentNameSchema.parse(`${programName(programId)}${BY_TEXT}`));
        await change((now) => ({ ...now, programs: { ...now.programs, [programId]: { id: agent.id, key } } }));
      }
    }
    // It may have been disconnected while this waited.
    await change((now) => (id === null || programId !== null || isConnected(id) ? { ...now, chosen: id } : now));
    return { ...before, chosen: current() === null ? null : state.chosen };
  }

  return {
    current,
    turns,
    list: () => list(),
    choose,
    open: (url) => announce(url),
    async welcome(agentId) {
      turns.startOver(agentId);
      await choose(agentId);
    },
    async forget(agentId) {
      turns.forget(agentId);
      const answered = agentIn(state) === agentId;
      await change((now) => (agentIn(now) === agentId ? { ...now, chosen: null } : now));
      return answered;
    },
  };
}
