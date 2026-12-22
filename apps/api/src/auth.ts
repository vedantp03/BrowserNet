import { createHash, timingSafeEqual } from "node:crypto";
import type { Actor } from "@browsernet/contracts";

export interface ApiAuth {
  ownerToken: string;
  /** key -> agentId, for keys that never change while the API runs. */
  agentKeys: Record<string, string>;
  /** The agent that a key or token from the registry belongs to, or null. */
  findAgent?: (credential: string) => string | null;
}

/** There is one owner, so the token stands for this id. */
export const OWNER_ID = "owner";

/** Header values arrive as Latin-1, so anything outside visible ASCII could never be presented correctly. */
const TOKEN = /^[\x21-\x7e]+$/;
const BEARER = /^Bearer ([\x21-\x7e]+)$/i;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function bearerOf(authorization: string | undefined): string | null {
  return BEARER.exec(authorization ?? "")?.[1] ?? null;
}

/** Throws at startup on credentials that are empty, unusable or shared between the owner and an agent. */
export function createAuthenticator(auth: ApiAuth): (authorization: string | undefined) => Actor | null {
  if (!TOKEN.test(auth.ownerToken)) throw new Error("The owner token must be a non-empty string of visible ASCII characters");

  const credentials: { hash: Buffer; actor: Actor }[] = [
    { hash: digest(auth.ownerToken), actor: { kind: "owner", id: OWNER_ID } },
  ];
  for (const [key, agentId] of Object.entries(auth.agentKeys)) {
    if (!TOKEN.test(key)) throw new Error("Every agent key must be a non-empty string of visible ASCII characters");
    if (agentId.length === 0) throw new Error("Every agent key needs an agent id");
    if (key === auth.ownerToken) throw new Error("An agent key equals the owner token, which would let that agent approve");
    credentials.push({ hash: digest(key), actor: { kind: "agent", id: agentId } });
  }
  if ((auth.findAgent?.(auth.ownerToken) ?? null) !== null) throw new Error("An agent key equals the owner token, which would let that agent approve");

  return (authorization) => {
    const token = bearerOf(authorization);
    if (token === null) return null;
    const presented = digest(token);
    let actor: Actor | null = null;
    // Every credential is compared every time, so timing does not show which one matched.
    for (const credential of credentials) {
      if (timingSafeEqual(credential.hash, presented)) actor = credential.actor;
    }
    if (actor !== null) return actor;
    const agentId = auth.findAgent?.(token) ?? null;
    return agentId === null ? null : { kind: "agent", id: agentId };
  };
}
