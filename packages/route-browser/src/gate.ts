import { matchesPath } from "./profile.ts";
import type { CheckoutProfile } from "./profile.ts";

export type Mode = "quote" | "execute" | "inspect";

export interface OutgoingRequest {
  method: string;
  url: string;
  /** A navigation of a whole tab, as opposed to a frame inside it or a script request. */
  topLevelNavigation: boolean;
}

/** `submit` marks the one payment submission; whoever receives it must send it exactly once. */
export type GateVerdict = "pass" | "submit" | "refuse";

const READ_ONLY = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Decides at the network which requests may leave, so that "at most one submission" does not depend on
 * what the page does with a click. It opens once, for one submission, and never opens again after that.
 */
export class SubmissionGate {
  readonly #mode: Mode;
  readonly #merchantOrigin: string;
  readonly #profile: CheckoutProfile;
  #armed = false;
  #submissions = 0;

  constructor(mode: Mode, merchantOrigin: string, profile: CheckoutProfile) {
    this.#mode = mode;
    this.#merchantOrigin = merchantOrigin;
    this.#profile = profile;
  }

  /** How many payment submissions were let out: zero or one. Zero proves that nothing was sent. */
  get submissions(): number {
    return this.#submissions;
  }

  arm(): void {
    this.#armed = this.#mode === "execute" && this.#submissions === 0;
  }

  seal(): void {
    this.#armed = false;
  }

  judge(request: OutgoingRequest): GateVerdict {
    if (READ_ONLY.has(request.method.toUpperCase())) return "pass";
    if (this.#mode === "inspect") return "refuse";
    const url = new URL(request.url);
    const toSubmitPath = url.origin === this.#merchantOrigin && matchesPath(this.#profile.paths.submit, url.pathname);
    // While paying, a form post of the whole page is a submission wherever the form points.
    const isSubmission = toSubmitPath || (this.#mode === "execute" && request.topLevelNavigation);
    if (!isSubmission) return "pass";
    if (!this.#armed) return "refuse";
    this.#armed = false;
    this.#submissions += 1;
    return "submit";
  }
}
