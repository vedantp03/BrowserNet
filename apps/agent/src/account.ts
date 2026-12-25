import { AgentProgramIdSchema } from "@browsernet/contracts";
import { createSecretFile } from "@browsernet/contracts/secret-file";
import { z } from "zod";
import { pause } from "./network.ts";
import { refresh, revoke, SignedOut, type Tokens } from "./sign-in.ts";

/** An answer may take four minutes, and the agent uses the same key all along. */
const LEAST_MS = 10 * 60_000;
const RETRY_MS = 5_000;

const TokensSchema = z.object({ clientId: z.string(), accessToken: z.string(), refreshToken: z.string(), expiresAt: z.number() });
const SavedSchema = z.object({ program: AgentProgramIdSchema, tokens: TokensSchema.nullable() });
export type Saved = z.infer<typeof SavedSchema>;

export interface Account {
  /** What was used here the last time. */
  saved(): Saved | null;
  /** Takes over a new sign-in, and ends the one before. */
  adopt(program: Saved["program"], tokens: Tokens): Promise<void>;
  /** A key that is good for a while. Rejects with `SignedOut` when there is none to be had. */
  key(isRefused: boolean): Promise<string>;
  forget(): Promise<void>;
}

/**
 * Keeps the sign-in at one BrowserNet, in a file that only the current user can read. `signal` ends all of its
 * work, and `onUnsaved` hears of a renewed sign-in that is only in memory.
 */
export async function openAccount(path: string, url: string, signal: AbortSignal, onUnsaved: () => void = () => undefined): Promise<Account> {
  const file = createSecretFile(path);
  let saved = SavedSchema.safeParse(await file.load()).data ?? null;
  let renewing: Promise<Tokens> | null = null;

  async function renew(old: Tokens, program: Saved["program"]): Promise<Tokens> {
    let tokens: Tokens | null = null;
    while (tokens === null) {
      try {
        tokens = await refresh(url, old, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof SignedOut) {
          saved = { program, tokens: null };
          await file.save(saved).catch(() => undefined);
          throw error;
        }
        await pause(RETRY_MS, signal);
      }
    }
    saved = { program, tokens };
    // Before it is used, because the old one stops working then. With a full disk, this one is still good while this runs.
    await file.save(saved).catch(onUnsaved);
    return tokens;
  }

  return {
    saved: () => saved,
    async adopt(program, tokens) {
      const earlier = saved?.tokens ?? null;
      await file.save({ program, tokens });
      saved = { program, tokens };
      // Nobody could use or end that one any more, and the owner would go on seeing it.
      if (earlier !== null) await revoke(url, earlier, signal).catch(() => undefined);
    },
    async key(isRefused) {
      if (renewing !== null) return (await renewing).accessToken;
      if (saved === null || saved.tokens === null) throw new SignedOut("BrowserNet has ended this sign-in.");
      const { program, tokens } = saved;
      if (!isRefused && tokens.expiresAt - Date.now() > LEAST_MS) return tokens.accessToken;
      // One at a time, or two would use up the same token.
      renewing = renew(tokens, program);
      try {
        return (await renewing).accessToken;
      } finally {
        renewing = null;
      }
    },
    async forget() {
      saved = null;
      await file.clear();
    },
  };
}
