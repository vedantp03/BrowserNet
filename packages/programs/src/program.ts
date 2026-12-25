import type { AgentProgramId } from "@browsernet/contracts";
import type { Runner } from "./run.ts";

/** What may be in a key, as RFC 6750 has it. Some programs would take other characters for the name of a variable or a file. */
export const KEY = /^[A-Za-z0-9._~+/-]+=*$/;

/** Where the agent finds BrowserNet's tools, and the key that it uses there. */
export interface Connection {
  mcpUrl: string;
  key: string;
}

export interface Turn {
  /** What the owner texted, with what BrowserNet adds to it. */
  text: string;
  /** How the agent is to shop and to write. */
  instructions: string;
}

/** An agent program that belongs to the owner, runs on this computer and is signed in as them. */
export interface AgentProgram {
  id: AgentProgramId;
  name: string;
  /** What stands in the way of using it, as a sentence for the owner. Null when nothing does. */
  problem(): Promise<string | null>;
  /** Starts it for one text and returns what it says. Rejects with a `ProgramError` when it cannot. Without a connection, it has no tools at all. */
  answer(turn: Turn, connection: Connection | null, signal: AbortSignal): Promise<string>;
}

/** The message is a full sentence for the owner. */
export class ProgramError extends Error {
  /** What the program itself wrote, for the computer that it runs on. */
  readonly details: string;
  /** The program's own reason, which the message only repeats. Whoever passes that on has to show whose words they are. */
  readonly said: string | null;

  constructor(message: string, { details = "", said = null }: { details?: string; said?: string | null } = {}) {
    super(message);
    this.name = "ProgramError";
    this.details = details;
    this.said = said;
  }
}

export const saidInstead = (said: string, details = ""): ProgramError => new ProgramError(`It says: ${said}`, { said, details });

export interface Reply {
  text: string;
  /** The program's own name for the conversation. */
  session: string;
}

export interface Ask {
  turn: Turn;
  /** Null when it is only to say something. */
  connection: Connection | null;
  /** Null for a new conversation. */
  session: string | null;
  /** The program has this to itself, so that no project's instructions get into the conversation. */
  folder: string;
  /** For files that hold the key. Outside of `folder`. */
  home: string;
  run: Runner;
  /** What the program gets to see. */
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
}

/**
 * How one program is started. Each of them can be talked into things by what a store writes, so an adapter
 * must leave the program without any tool but BrowserNet's: no files, no commands, no web. `test/real-programs.ts`
 * proves that with the real ones.
 */
export interface Adapter {
  name: string;
  /** What it is started with. */
  command: string;
  /** Where people get it. */
  site: string;
  /** Variables that belong to the program, and those of them that the owner may have set for a reason. */
  variables: { all: RegExp; kept: RegExp };
  problem(run: Runner, env: NodeJS.ProcessEnv): Promise<string | null>;
  /** Null when it ended without an answer. Rejects with a `ProgramError` when it said why. */
  ask(ask: Ask): Promise<Reply | null>;
}
