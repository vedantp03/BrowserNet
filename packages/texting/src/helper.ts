/** The owner's own agent, which answers whatever is more than a yes or a no. */
export interface TextHelper {
  /** Stands in front of everything it says, so that nobody takes it for BrowserNet. */
  name: string;
  /** Its purchases carry this ID. */
  agentId: string;
  /** Gives it what the owner texted, and returns what it says. Rejects with a `HelperError` when it cannot. */
  answer(text: string, signal: AbortSignal): Promise<string>;
}

/** The message is a full sentence for the owner. */
export class HelperError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HelperError";
  }
}
