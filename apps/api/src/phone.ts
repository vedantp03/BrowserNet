import { type PhoneAnswer, type PhoneConnector, type PhoneSetup, type PhoneStatus, Secret } from "@browsernet/contracts";
import { createPhotonService, openPhoneLine, PhoneError, type PhoneLine, readOwner, type TextShopper } from "@browsernet/texting";
import { z } from "zod";
import type { SecretFile } from "./secret-file.ts";

const CHECK_TIMEOUT_MS = 15_000;

const AccountSchema = z.object({ projectId: z.string(), apiKey: z.string(), owners: z.array(z.string()).min(1) });
type Account = z.infer<typeof AccountSchema>;

export interface PhoneFiles {
  /** The key, and the number that a YES may come from. */
  account: SecretFile;
  /** How far the conversation with the phone has got. */
  state: SecretFile;
}

export interface PhoneOptions {
  texts: TextShopper;
  files: PhoneFiles;
  /** Tells practice from real stores, which share the phone. */
  conversation: string;
  /** Where Photon is. Only tests change it. */
  baseUrl?: string;
}

export interface Phone extends PhoneConnector {
  /** Null when no phone is connected. */
  status(): PhoneStatus | null;
  close(): Promise<void>;
}

/** Connects the owner's real phone to the conversation, and remembers it. */
export async function openPhone({ texts, files, conversation, baseUrl }: PhoneOptions): Promise<Phone> {
  let line: PhoneLine | null = null;
  let last: Promise<unknown> = Promise.resolve();

  /** One change at a time, so that there are never two connections. */
  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = last.then(work, work);
    last = turn.catch(() => undefined);
    return turn;
  }

  const serviceFor = ({ projectId, apiKey }: Omit<Account, "owners">) => createPhotonService({ projectId, apiKey: new Secret(apiKey), ...(baseUrl !== undefined && { baseUrl }) });

  async function dial(account: Account): Promise<void> {
    line = await openPhoneLine({ texts, service: serviceFor(account), owners: account.owners, conversation, store: files.state });
  }

  async function hangUp(): Promise<void> {
    const before = line;
    line = null;
    await before?.close();
  }

  async function connect({ projectId, apiKey, owner }: PhoneSetup): Promise<PhoneAnswer> {
    const read = owner.split(",").map(readOwner);
    const owners = read.filter((one) => one !== null);
    if (owners.length < read.length) return { problem: "That is no phone number or email. Write the number with its country code, such as +1 415 555 0100." };
    try {
      await serviceFor({ projectId, apiKey }).check(AbortSignal.timeout(CHECK_TIMEOUT_MS));
    } catch (error) {
      if (error instanceof PhoneError) return { problem: error.message };
      throw error;
    }
    await hangUp();
    const account: Account = { projectId, apiKey, owners };
    // What is known about the phone before could lead answers to somebody else's.
    await files.state.clear();
    await files.account.save(account);
    await dial(account);
    return { problem: null };
  }

  const saved = AccountSchema.safeParse(await files.account.load()).data;
  if (saved !== undefined) await dial(saved);

  return {
    status: () => line?.status() ?? null,
    connect: (setup) => inTurn(() => connect(setup)),
    disconnect: () =>
      inTurn(async () => {
        await hangUp();
        await files.account.clear();
        await files.state.clear();
        return { problem: null };
      }),
    close: () => inTurn(hangUp),
  };
}
