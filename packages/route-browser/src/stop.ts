import type { Failure } from "@browsernet/contracts";

/** Ends an operation for a reason this package worked out itself, in its own words. */
export class Stop extends Error {
  readonly failure: Failure;

  constructor(code: Failure["code"], message: string, details: Omit<Failure, "code" | "message"> = {}) {
    super(message);
    this.name = "Stop";
    this.failure = { code, message, ...details };
  }
}

/** Carries an error thrown by core's hooks or the credential past this package's error handling, unchanged. */
export class HookError extends Error {
  readonly original: unknown;

  constructor(original: unknown) {
    super("A checkout hook stopped this operation");
    this.name = "HookError";
    this.original = original;
  }
}

export async function callHook<T>(hook: () => Promise<T>): Promise<T> {
  try {
    return await hook();
  } catch (error) {
    throw new HookError(error);
  }
}

export function interruption(signal: AbortSignal): Failure {
  const reason: unknown = signal.reason;
  return reason instanceof Error && reason.name === "TimeoutError"
    ? { code: "CHECKOUT_TIMEOUT", message: "The checkout took longer than it was allowed to." }
    : { code: "CHECKOUT_INTERRUPTED", message: "The checkout was stopped before it finished." };
}
