const REDACTED = "[redacted]";
const INSPECT = Symbol.for("nodejs.util.inspect.custom");

/**
 * Holds a sensitive value so that logging, JSON, string interpolation and util.inspect all print
 * "[redacted]". The only way to read the value is `reveal()`, which makes every use easy to find.
 */
export class Secret<T = string> {
  readonly #value: T;

  constructor(value: T) {
    this.#value = value;
  }

  reveal(): T {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.toPrimitive](): string {
    return REDACTED;
  }

  [INSPECT](): string {
    return REDACTED;
  }
}

export interface CardDetails {
  number: Secret;
  cvc: Secret;
  expMonth: number;
  expYear: number;
  name: string;
  postalCode: string;
}

/** Thrown by a second `use()` of the same handle. */
export class CredentialAlreadyUsedError extends Error {
  constructor() {
    super("This credential handle was already used");
    this.name = "CredentialAlreadyUsedError";
  }
}

/** A one-shot capability to use a card. Brand and last four are safe to log; the rest is not. */
export interface CredentialHandle {
  readonly brand: string;
  readonly last4: string;
  /** Calls `fn` with the card once. A second call rejects with CredentialAlreadyUsedError. */
  use<T>(fn: (card: CardDetails) => Promise<T>): Promise<T>;
}

export function createCredentialHandle(meta: { brand: string; last4: string }, load: () => Promise<CardDetails>): CredentialHandle {
  let used = false;
  return {
    brand: meta.brand,
    last4: meta.last4,
    async use(fn) {
      if (used) throw new CredentialAlreadyUsedError();
      used = true;
      return fn(await load());
    },
  };
}
