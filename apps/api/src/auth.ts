import { createHash, timingSafeEqual } from "node:crypto";
import type { Actor } from "@browsernet/contracts";

export interface ApiAuth {
  ownerToken: string;
  /** key -> agentId */
  agentKeys: Record<string, string>;
}

/** There is one owner, so the token stands for this id. */
export const OWNER_ID = "owner";

/** Header values arrive as Latin-1, so anything outside visible ASCII could never be presented correctly. */
const TOKEN = /^[\x21-\x7e]+$/;
const BEARER = /^Bearer ([\x21-\x7e]+)$/i;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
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

  return (authorization) => {
    const token = BEARER.exec(authorization ?? "")?.[1];
    if (token === undefined) return null;
    const presented = digest(token);
    let actor: Actor | null = null;
    // Every credential is compared every time, so timing does not show which one matched.
    for (const credential of credentials) {
      if (timingSafeEqual(credential.hash, presented)) actor = credential.actor;
    }
    return actor;
  };
}
