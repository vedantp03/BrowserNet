import { openPgliteStore } from "@browsernet/core";
import type { PhotonOptions } from "@browsernet/texting";
import { OWNER_ID } from "./auth.ts";
import { closeAll, type Closer } from "./closers.ts";
import { createCredentials, type Credentials } from "./credentials.ts";
import type { PhoneFiles } from "./phone.ts";
import { createSecretMemory, type SecretFile } from "@browsernet/contracts/secret-file";
import { DEFAULT_API_PORT, DEFAULT_CONSOLE_URL, serve } from "./serve.ts";
import { createStores, type StoresOptions } from "./stores.ts";
import type { TextHelperOptions } from "./text-helpers.ts";

export interface LiveOptions extends StoresOptions {
  dataDir?: string;
  credentials?: Credentials;
  accountFile?: SecretFile;
  agentsFile?: SecretFile;
  textsFile?: SecretFile;
  helperFile?: SecretFile;
  /** Where an agent that answers texts keeps its files. Without it, fixed rules answer. */
  helperHome?: string;
  helperCommands?: TextHelperOptions["commands"];
  /** The connection to the owner's phone. In memory when left out. */
  phoneFiles?: PhoneFiles;
  /** BrowserNet's own project at Photon. Without it, no phone can be connected. */
  photon?: PhotonOptions;
  consoleUrl?: string;
  port?: number;
}

export interface Live extends Credentials {
  apiUrl: string;
  close(): Promise<void>;
}

/** Real stores for one owner, on their own computer. */
export async function startLive(options: LiveOptions = {}): Promise<Live> {
  const credentials = options.credentials ?? createCredentials();
  const closers: Closer[] = [];
  try {
    const store = await openPgliteStore({ dataDir: options.dataDir });
    closers.push(() => store.close());
    const consoleUrl = options.consoleUrl ?? DEFAULT_CONSOLE_URL;
    const { mode, limits, open } = createStores(options, consoleUrl);
    const apiUrl = await serve({
      ...(await open({ id: OWNER_ID, store, accountFile: options.accountFile ?? createSecretMemory(), closers })),
      credentials,
      mode,
      limits,
      agentsFile: options.agentsFile ?? createSecretMemory(),
      textsFile: options.textsFile ?? createSecretMemory(),
      helperFile: options.helperFile ?? createSecretMemory(),
      helperHome: options.helperHome ?? null,
      ...(options.helperCommands && { helperCommands: options.helperCommands }),
      phoneFiles: options.phoneFiles ?? { account: createSecretMemory(), state: createSecretMemory() },
      photon: options.photon ?? null,
      consoleUrl,
      port: options.port ?? DEFAULT_API_PORT,
      closers,
    });
    let closing: Promise<void> | undefined;
    return { apiUrl, ...credentials, close: () => (closing ??= closeAll(closers)) };
  } catch (error) {
    // The reason it did not start matters more than a problem while clearing up.
    await closeAll(closers).catch(() => undefined);
    throw error;
  }
}
