import type { PhoneAnswer, PhoneConnector, PhoneSetup, PhoneStatus } from "@browsernet/contracts";
import { createPhotonService, openPhoneLine, PhoneError, type PhoneLine, type PhoneSeat, type PhotonOptions, readOwner, type TextShopper } from "@browsernet/texting";
import { z } from "zod";
import type { SecretFile } from "./secret-file.ts";

const PHOTON_TIMEOUT_MS = 15_000;

const AccountSchema = z.object({
  /** The project that the number is registered with. In another one it means nothing. */
  projectId: z.string(),
  /** The number or address that a YES may come from. */
  owner: z.string(),
  seat: z.object({ id: z.string().nullable(), number: z.string().nullable() }),
});
type Account = z.infer<typeof AccountSchema>;

export interface PhoneFiles {
  /** Whose phone it is. */
  account: SecretFile;
  /** How far the conversation with the phone has got. */
  state: SecretFile;
}

export interface PhoneOptions {
  texts: TextShopper;
  /** BrowserNet's own project, for all owners. Null when it was not set up, and then no phone can be connected. */
  photon: PhotonOptions | null;
  files: PhoneFiles;
  /** Tells practice from real stores, which share the phone. */
  conversation: string;
  report?: (context: string, error: unknown) => void;
}

export interface Phone extends PhoneConnector {
  /** Null when no phone is connected. */
  status(): PhoneStatus | null;
  close(): Promise<void>;
}

const NOT_SET_UP = "This BrowserNet cannot text phones yet. It needs PHOTON_PROJECT_ID and PHOTON_API_KEY in its .env file.";
const NO_OWNER = "That is no phone number or email. Write the number with its country code, such as +1 415 555 0100.";

const defaultReport = (context: string, error: unknown): void => console.error(`[browsernet/phone] ${context}: ${error instanceof Error ? error.message : "unknown error"}`);

/** Connects the owner's real phone to the conversation, and remembers it. */
export async function openPhone({ texts, photon, files, conversation, report = defaultReport }: PhoneOptions): Promise<Phone> {
  const service = photon && createPhotonService(photon);
  let line: PhoneLine | null = null;
  let account: Account | null = null;
  let last: Promise<unknown> = Promise.resolve();

  /** One change at a time, so that there are never two connections. */
  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = last.then(work, work);
    last = turn.catch(() => undefined);
    return turn;
  }

  async function dial(next: Account): Promise<void> {
    if (service === null) return;
    account = next;
    line = await openPhoneLine({ texts, service, owner: next.owner, number: next.seat.number, conversation, store: files.state });
  }

  async function hangUp(): Promise<void> {
    const before = line;
    line = null;
    await before?.close();
  }

  /** Every plan has a limited number of places. One that cannot be given back now is found again when the same owner returns. */
  async function giveBack({ seat }: Account): Promise<void> {
    if (seat.id === null) return;
    await service?.release(seat.id, AbortSignal.timeout(PHOTON_TIMEOUT_MS)).catch((error: unknown) => report("could not give the place at Photon back", error));
  }

  async function connect(setup: PhoneSetup): Promise<PhoneAnswer> {
    if (service === null) return { problem: NOT_SET_UP };
    const owner = readOwner(setup.owner);
    if (owner === null) return { problem: NO_OWNER };
    let seat: PhoneSeat;
    try {
      const signal = AbortSignal.timeout(PHOTON_TIMEOUT_MS);
      await service.check(signal);
      seat = await service.seat(owner, signal);
    } catch (error) {
      if (error instanceof PhoneError) return { problem: error.message };
      throw error;
    }
    const before = account;
    await hangUp();
    // What is known about the phone before could lead answers to somebody else's.
    await files.state.clear();
    const next: Account = { projectId: service.account, owner, seat };
    await files.account.save(next);
    await dial(next);
    if (before !== null && before.owner !== owner) await giveBack(before);
    return { problem: null };
  }

  const saved = AccountSchema.safeParse(await files.account.load()).data;
  if (saved !== undefined && saved.projectId === service?.account) await dial(saved);

  return {
    status: () => line?.status() ?? null,
    connect: (setup) => inTurn(() => connect(setup)),
    disconnect: () =>
      inTurn(async () => {
        const before = account;
        account = null;
        await hangUp();
        await files.account.clear();
        await files.state.clear();
        if (before !== null) await giveBack(before);
        return { problem: null };
      }),
    close: () => inTurn(hangUp),
  };
}
