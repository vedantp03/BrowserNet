import { type AgentProgram, ProgramError } from "@browsernet/programs";
import { type BrowserNet, type IncomingText, pause } from "./network.ts";

const SHORT_PAUSE_MS = 1_000;
const MAX_ANSWER_LENGTH = 4_000;

export interface ListenOptions {
  net: BrowserNet;
  program: AgentProgram;
  mcpUrl: string;
  /** For the agent itself. It has to last for a whole answer. */
  key: () => Promise<string>;
  say: (line: string) => void;
  /** Where the owner chooses who answers. */
  textsPage: string;
  /** Said with the first answer: until when it goes on. */
  goesOn: string;
  /** Hears whether the owner wants this one to answer, each time that it has reached BrowserNet. */
  onReached?: (isChosen: boolean) => void;
  signal: AbortSignal;
}

interface Work {
  id: string;
  stop: AbortController;
  /** What it has to say is on its way, so there is nothing left to stop. */
  isAnswering: boolean;
}

/**
 * Waits for texts, which costs nothing, and starts the owner's agent for each. It goes on waiting while the
 * agent works: BrowserNet knows from that that somebody is there, and says when the owner has moved on.
 */
export async function listen({ net, program, mcpUrl, key, say, textsPage, goesOn, onReached = () => undefined, signal }: ListenOptions): Promise<never> {
  let current: Work | null = null;
  let lastDone: Promise<void> = Promise.resolve();
  let isChosenSaid: boolean | null = null;

  async function work({ id, text, instructions, msLeft }: IncomingText, mine: Work): Promise<void> {
    const limit = AbortSignal.any([signal, mine.stop.signal, AbortSignal.timeout(Math.max(0, msLeft))]);
    let answer: { text: string; isProblem: boolean };
    try {
      const said = await program.answer({ text, instructions }, { mcpUrl, key: await key() }, limit);
      answer = { text: said.trim().slice(0, MAX_ANSWER_LENGTH), isProblem: false };
    } catch (error) {
      if (limit.aborted) return void (signal.aborted || say(mine.stop.signal.aborted ? "That one is over. Nobody waits for the answer any more." : `${program.name} took too long.`));
      const isKnown = error instanceof ProgramError;
      say(isKnown ? error.message : `Something went wrong: ${error instanceof Error ? error.message : "unknown error"}`);
      if (isKnown && error.details !== "") say(error.details.trim());
      // BrowserNet says itself whose words these are.
      answer = { text: isKnown ? (error.said ?? error.message).slice(0, MAX_ANSWER_LENGTH) : "Something went wrong on the computer that it runs on.", isProblem: true };
    }
    mine.isAnswering = true;
    try {
      const isDelivered = await net.answer(id, answer.text, answer.isProblem, limit);
      if (!answer.isProblem) say(isDelivered ? "Answered." : "The answer came too late.");
    } catch (error) {
      if (!limit.aborted) throw error;
    }
  }

  let failure: unknown = null;
  for (;;) {
    signal.throwIfAborted();
    if (failure !== null) throw failure;
    const named: Work | null = current;
    const { isChosen, text, isOver } = await net.next({ isFirst: isChosenSaid === null, workingOn: named?.id ?? null }, signal);
    onReached(isChosen);
    if (isOver && current === named) {
      if (named?.isAnswering === false) named.stop.abort();
      current = null;
    }
    if (isChosen !== isChosenSaid) {
      say(isChosen ? `${program.name} answers your texts now. ${goesOn}` : `${program.name} does not answer your texts at the moment. To have it answer, choose it on ${textsPage}`);
      isChosenSaid = isChosen;
    }
    if (!isChosen) {
      // It goes on waiting, to be there at once when the owner chooses it.
      await pause(SHORT_PAUSE_MS, signal);
      continue;
    }
    if (text === null) continue;
    current?.stop.abort();
    await lastDone;
    say(`A text has come in. ${program.name} is on it.`);
    const mine: Work = { id: text.id, stop: new AbortController(), isAnswering: false };
    current = mine;
    lastDone = work(text, mine)
      .catch((error: unknown) => void (failure = error))
      .finally(() => {
        if (current === mine) current = null;
      });
  }
}
