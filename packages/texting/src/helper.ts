/** The owner's own agent, which answers whatever is more than a yes or a no. */
export interface TextHelper {
  /** Stands in front of everything it says, so that nobody takes it for BrowserNet. */
  name: string;
  /** Its purchases carry this ID. */
  agentId: string;
  /** Gives it what the owner texted, and returns what it says. Rejects with a `HelperError` when it cannot. `onWoken` is called when it is being started for this, which takes a while that the owner should know about. `earlier` is what it was given and has said before, for one that begins without a memory of it. */
  answer(text: string, signal: AbortSignal, onWoken?: () => void, earlier?: string): Promise<string>;
  /** How long the owner waits for it, when that is not the usual time. */
  answerMs?: number;
}

/** The message is a full sentence for the owner, or what the agent itself gave as the reason. */
export class HelperError extends Error {
  /** Whether the agent is not there at all. The owner hears that once, and not with every text. */
  readonly isAway: boolean;
  /** Whether these are the agent's words. It reads what stores write, so the owner has to see that BrowserNet did not say them. */
  readonly isTheirs: boolean;
  /** Whether the owner wants somebody else to answer now. They did that themselves, so nobody has to tell them. */
  readonly isReplaced: boolean;

  constructor(message: string, { isAway = false, isTheirs = false, isReplaced = false }: { isAway?: boolean; isTheirs?: boolean; isReplaced?: boolean } = {}) {
    super(message);
    this.name = "HelperError";
    this.isAway = isAway;
    this.isTheirs = isTheirs;
    this.isReplaced = isReplaced;
  }
}
