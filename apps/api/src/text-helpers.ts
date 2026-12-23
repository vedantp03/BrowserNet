import { AgentNameSchema, type AppInfo, type TextHelperChooser, TextHelperIdSchema, type TextHelpers } from "@browsernet/contracts";
import type { TextHelper } from "@browsernet/texting";
import { z } from "zod";
import type { AgentRegistry } from "./agents.ts";
import { claudeCodeProblem, createClaudeCode } from "./claude-code.ts";
import type { SecretFile } from "./secret-file.ts";

/** How the owner sees it among their agents and beside its purchases. */
const AGENT_NAME = AgentNameSchema.parse("Claude Code, by text");

/** The page that shows it is loaded again with every text. */
const CHECK_TTL_MS = 60_000;

const StateSchema = z.object({
  chosen: TextHelperIdSchema.nullable(),
  /** The agent that it connects as. The registry only keeps a hash of the key. */
  agent: z.object({ id: z.string(), key: z.string() }).nullable(),
});

export interface TextHelperOptions {
  agents: AgentRegistry;
  file: SecretFile;
  /** Where the helper keeps its own files. Null when nothing may be kept on disk, and then there is no helper. */
  home: string | null;
  limits: { perPurchase: number; currency: string };
  mode: AppInfo["mode"];
  command?: string[];
  clock?: () => number;
}

export interface TextHelperRegistry extends TextHelperChooser {
  current(): TextHelper | null;
  /** Agents can connect here from now on. */
  open(mcpUrl: string): void;
}

/** Remembers which of the owner's agents answers their texts, and connects it like any other agent. */
export async function openTextHelpers({ agents, file, home, limits, mode, command, clock = Date.now }: TextHelperOptions): Promise<TextHelperRegistry> {
  const state = StateSchema.safeParse(await file.load()).data ?? { chosen: null, agent: null };
  let announce: (url: string) => void = () => undefined;
  const mcpUrl = new Promise<string>((resolve) => (announce = resolve));
  let helper: TextHelper | null = null;

  const isConnected = (id: string): boolean => agents.list().some((agent) => agent.id === id && agent.disconnectedAt === null);
  function build(): void {
    helper = state.chosen === null || state.agent === null || home === null ? null : createClaudeCode({ home, agentId: state.agent.id, key: state.agent.key, mcpUrl, limits, mode, ...(command && { command }) });
  }
  build();

  /** Null as well once the owner has disconnected it on the Connections page. */
  const current = (): TextHelper | null => (helper !== null && isConnected(helper.agentId) ? helper : null);
  let checked: { at: number; problem: Promise<string | null> } | null = null;
  function check(isFresh: boolean): Promise<string | null> {
    if (isFresh || checked === null || clock() - checked.at > CHECK_TTL_MS) checked = { at: clock(), problem: claudeCodeProblem(command) };
    return checked.problem;
  }
  const list = async (isFresh = false): Promise<TextHelpers> => ({
    chosen: current() === null ? null : state.chosen,
    available: home === null ? [] : [{ id: "claude-code", name: "Claude Code", problem: await check(isFresh) }],
  });

  return {
    current,
    list: () => list(),
    async choose(id) {
      const before = await list(id !== null);
      if (id !== null && before.available.find((option) => option.id === id)?.problem !== null) return before;
      if (id !== null && (state.agent === null || !isConnected(state.agent.id))) {
        const { agent, key } = await agents.createKey(AGENT_NAME);
        state.agent = { id: agent.id, key };
      }
      state.chosen = id;
      await file.save(state);
      build();
      return { ...before, chosen: id };
    },
    open: (url) => announce(url),
  };
}
