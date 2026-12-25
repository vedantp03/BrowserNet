import { AGENT_PROGRAM_IDS, AgentNameSchema, type AgentProgramId, AgentProgramIdSchema, type AppInfo, BY_TEXT, type TextHelperChooser, type TextHelperOption, type TextHelpers, type TextTurns } from "@browsernet/contracts";
import type { SecretFile } from "@browsernet/contracts/secret-file";
import { type AgentProgram, createProgram, installedPrograms, ProgramError, programName, shopperInstructions } from "@browsernet/programs";
import { HELPER_TIMEOUT_MS, HelperError, type TextHelper } from "@browsernet/texting";
import { z } from "zod";
import type { AgentRegistry } from "./agents.ts";
import { withoutSecrets } from "./settings.ts";
import type { PostToPublic } from "./public-post.ts";
import { createTextTurns, isReplaced, WAKE_MS } from "./text-turns.ts";
import { createWakers, type Waker, WakerSchema, type Wakers } from "./wakers.ts";

/** The page that shows it is loaded again with every text. */
const CHECK_TTL_MS = 60_000;

/** The agent that a program connects as. The registry only keeps a hash of the key. */
const ConnectedAsSchema = z.object({ id: z.string(), key: z.string() });
const StateSchema = z.object({ chosen: z.string().nullable(), programs: z.partialRecord(AgentProgramIdSchema, ConnectedAsSchema), /** By the agent's ID. */ wakers: z.record(z.string(), WakerSchema).default({}), /** Whether the owner has heard that the chosen one can be woken. */ isAwakeSaid: z.boolean().default(false) });
type State = z.infer<typeof StateSchema>;
/** From when Claude Code was the only one. */
const EarlierSchema = z.object({ chosen: z.literal("claude-code").nullable(), agent: ConnectedAsSchema.nullable() }).transform(({ chosen, agent }): State => ({ chosen, programs: agent === null ? {} : { "claude-code": agent }, wakers: {}, isAwakeSaid: false }));

export interface TextHelperOptions {
  agents: AgentRegistry;
  file: SecretFile;
  /** Where the programs on this computer keep their files. Null when none may be started here. */
  home: string | null;
  limits: { perPurchase: number; currency: string };
  mode: AppInfo["mode"];
  /** What to start for a program instead of looking for it. Only tests set it. */
  commands?: Partial<Record<AgentProgramId, string[]>>;
  /** Called when the chosen agent can be woken from now on, and could not before. */
  onAwake?: (agentId: string) => void;
  /** How to reach the apps that wake agents. Only tests set it. */
  reach?: { send?: typeof fetch; post?: PostToPublic };
  clock?: () => number;
}

export interface TextHelperRegistry extends TextHelperChooser {
  current(): TextHelper | null;
  /** For the agents that come for the texts by themselves. */
  turns: TextTurns;
  events: Pick<Wakers, "subscribe" | "unsubscribe">;
  /** Whether a text reaches it without anything else that the owner has to do. */
  isReady(agentId: string): boolean;
  isAnswering(agentId: string): boolean;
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

const APPS: Record<string, TextHelperOption["app"]> = { "claude.ai": "claude", "claude.com": "claude", "chatgpt.com": "chatgpt" };

/** What stands in front of everything that it says. */
export const spokenName = (name: string): string => (name.endsWith(BY_TEXT) ? name.slice(0, -BY_TEXT.length) : name);

/** Remembers which of the owner's agents answers their texts, and gets the texts to it. */
export async function openTextHelpers({ agents, file, home, limits, mode, commands, onAwake = () => undefined, reach = {}, clock = Date.now }: TextHelperOptions): Promise<TextHelperRegistry> {
  let state: State = z.union([StateSchema, EarlierSchema]).safeParse(await file.load()).data ?? { chosen: null, programs: {}, wakers: {}, isAwakeSaid: false };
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
  const isChosen = (agentId: string): boolean => state.chosen === agentId && isConnected(agentId);
  const NO_WAKER: Waker = { task: null, subscriptions: [] };
  const wakers = createWakers({
    read: (agentId) => (isConnected(agentId) ? state.wakers[agentId] : undefined),
    // It may have been disconnected while this waited.
    write: (agentId, update) => change((now) => (isConnected(agentId) ? { ...now, wakers: { ...now.wakers, [agentId]: update(now.wakers[agentId] ?? NO_WAKER) } } : now)),
    isChosen,
    // Its app can end and begin a subscription as often as it likes, and the owner only has to know once.
    onAwake(agentId) {
      let isNews = false;
      const said = change((now) => {
        isNews = !now.isAwakeSaid && isChosen(agentId);
        return isNews ? { ...now, isAwakeSaid: true } : now;
      });
      void said.then(
        () => isNews && onAwake(agentId),
        () => undefined,
      );
    },
    ...reach,
    clock,
  });
  const turns = createTextTurns({ isChosen, instructions, answerMs: HELPER_TIMEOUT_MS, waker: wakers, clock });

  /** Null as well once the owner has disconnected it on the Connections page. */
  function current(): TextHelper | null {
    const { chosen } = state;
    if (chosen === null) return null;
    const programId = AgentProgramIdSchema.safeParse(chosen).data;
    if (programId === undefined) {
      const agent = connected().find(({ id }) => id === chosen);
      return agent === undefined ? null : { name: spokenName(agent.name), agentId: agent.id, answer: (text, signal, onWoken, earlier) => turns.ask(agent.id, text, signal, onWoken, earlier), ...(wakers.canWake(agent.id) && { answerMs: HELPER_TIMEOUT_MS + WAKE_MS }) };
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
    const startable = await Promise.all(here.map(async (id): Promise<TextHelperOption> => ({ id, name: programName(id), kind: "program", problem: await check(id, fresh === id), isListening: true, canBeWoken: false, app: null, trouble: null })));
    const others = connected().filter(({ id }) => !own.has(id)).map(({ id, name, signIns: [latest] }): TextHelperOption => ({ id, name, kind: "agent", problem: null, isListening: turns.isListening(id), canBeWoken: wakers.canWake(id), app: (latest !== undefined && !latest.local && APPS[latest.returnsTo]) || null, trouble: turns.trouble(id) }));
    return { chosen, available: [...startable, ...others.toSorted((a, b) => Number(b.isListening || b.canBeWoken) - Number(a.isListening || a.canBeWoken))] };
  }

  // BrowserNet may have stopped between the two halves of a disconnect.
  await change((now) => {
    const agentId = agentIn(now);
    const isGone = agentId !== null && !isConnected(agentId);
    const wakers = Object.entries(now.wakers);
    const left = wakers.filter(([id]) => isConnected(id));
    if (!isGone && left.length === wakers.length) return now;
    return { ...now, wakers: Object.fromEntries(left), ...(isGone && { chosen: null, isAwakeSaid: false }) };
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
    await change((now) => (id === null || programId !== null || isConnected(id) ? { ...now, chosen: id, isAwakeSaid: now.chosen === id && now.isAwakeSaid } : now));
    if (id !== null) turns.tryAgain(id);
    return { ...before, chosen: current() === null ? null : state.chosen };
  }

  return {
    current,
    turns,
    events: {
      async subscribe(agentId, events) {
        const answer = await wakers.subscribe(agentId, events);
        // Its app is there.
        if ("id" in answer) turns.tryAgain(agentId);
        return answer;
      },
      unsubscribe: wakers.unsubscribe,
    },
    isReady: (agentId) => turns.isListening(agentId) || wakers.canWake(agentId),
    isAnswering: (agentId) => agentIn(state) === agentId,
    list: () => list(),
    async wakeByTask(agentId, task) {
      if (!isConnected(agentId)) return { problem: "This agent is not connected any more. Reload the page." };
      const answer = await wakers.setTask(agentId, task);
      if (answer.problem === null) turns.tryAgain(agentId);
      return answer;
    },
    choose,
    open: (url) => announce(url),
    async welcome(agentId) {
      turns.startOver(agentId);
      await choose(agentId);
      // What is told about this sign-in may be that something is left to do, and then the owner hears when it is done.
      if (!wakers.canWake(agentId)) await change((now) => (now.isAwakeSaid ? { ...now, isAwakeSaid: false } : now));
    },
    async forget(agentId) {
      turns.forget(agentId);
      const answered = agentIn(state) === agentId;
      await change((now) => {
        const { [agentId]: waker, ...wakers } = now.wakers;
        if (agentIn(now) !== agentId) return waker === undefined ? now : { ...now, wakers };
        return { ...now, chosen: null, wakers, isAwakeSaid: false };
      });
      return answered;
    },
  };
}
