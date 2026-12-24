import type { AgentConnection, SignInOrigin } from "@browsernet/contracts";
import { plainText } from "./text.ts";

/** The longest host that a sign-in may lead to, with its port. The end of a host says whose it is, so it is never cut. */
export const HOST_LENGTH = 300;

/**
 * Whether an app that uses the name of an earlier agent comes from somewhere that agent never signed in from.
 * Programs on this computer count as one place, because each of them gets a new port every time.
 */
export function isNewPlace({ returnsTo, local }: SignInOrigin, { signIns }: Pick<AgentConnection, "signIns">): boolean {
  return !signIns.some((earlier) => earlier.local === local && (local || earlier.returnsTo === returnsTo));
}

/** Where an agent has signed in from, latest first, each place once. */
export function signInPlaces({ signIns }: Pick<AgentConnection, "signIns">): string[] {
  return [...new Set(signIns.map(({ returnsTo, local }) => (local ? "an app on your own device" : plainText(returnsTo, HOST_LENGTH))))];
}
