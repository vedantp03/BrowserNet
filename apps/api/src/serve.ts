import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { AppInfo, ProductCatalog, PurchaseService, StoreAccount } from "@browsernet/contracts";
import type { PhotonOptions } from "@browsernet/texting";
import type { FastifyInstance } from "fastify";
import { createApi } from "./api.ts";
import { createAppClients } from "./app-clients.ts";
import { OWNER_ID } from "./auth.ts";
import type { Closer } from "./closers.ts";
import type { Credentials } from "./credentials.ts";
import { listenOnLocalhost } from "./loopback.ts";
import { openPhone, type PhoneFiles } from "./phone.ts";
import type { SecretFile } from "@browsernet/contracts/secret-file";
import { createSignIn } from "./sign-in.ts";
import { onlyOwner, openSpace } from "./space.ts";
import type { TextHelperOptions } from "./text-helpers.ts";

export const DEFAULT_API_PORT = 4100;
export const DEFAULT_CONSOLE_URL = "http://localhost:4200";
/** The agent that uses `agentKey` from the credentials file. */
const LOCAL_AGENT = { id: "agent-local", name: "Programs on this computer" };

/** How an app that can only start a program on this computer runs the MCP server. */
function stdioCommand(): Omit<NonNullable<AppInfo["stdio"]>, "env"> {
  return {
    command: process.execPath,
    args: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.resolve("@browsernet/mcp/stdio"))],
    keyVariable: "BROWSERNET_AGENT_KEY",
  };
}

export interface ServeOptions {
  service: PurchaseService;
  catalog: ProductCatalog;
  storeAccount: StoreAccount | null;
  credentials: Credentials;
  mode: AppInfo["mode"];
  limits: AppInfo["limits"];
  /** Where the connected agents are kept. */
  agentsFile: SecretFile;
  /** Where the conversation by text is kept. */
  textsFile: SecretFile;
  /** Which of the owner's agents answers their texts. */
  helperFile: SecretFile;
  /** Where that agent keeps its own files. Null to do without one. */
  helperHome: string | null;
  /** How to start it. Only tests change it. */
  helperCommands?: TextHelperOptions["commands"];
  phoneFiles: PhoneFiles;
  /** Null when this BrowserNet cannot text phones. */
  photon: PhotonOptions | null;
  consoleUrl: string;
  port: number;
  closers: Closer[];
}

/** Opens the API on this computer only, and returns its address. */
export async function serve({ service, catalog, storeAccount, credentials, mode, limits, agentsFile, textsFile, helperFile, helperHome, helperCommands, phoneFiles, photon, consoleUrl, port, closers }: ServeOptions): Promise<string> {
  const space = await openSpace({
    service,
    catalog,
    storeAccount,
    owner: { kind: "owner", id: OWNER_ID },
    mode,
    limits,
    files: { agents: agentsFile, texts: textsFile, helper: helperFile },
    helperHome,
    ...(helperCommands && { helperCommands }),
    openPhone: (texts) => openPhone({ texts, photon, files: phoneFiles, conversation: mode }),
    closers,
  });
  const { agents, helpers } = space;
  await agents.adoptKey(LOCAL_AGENT.id, LOCAL_AGENT.name, credentials.agentKey);
  const api = createApi({
    identify: onlyOwner({ ownerToken: credentials.ownerToken, agentKeys: {}, findAgent: (credential) => agents.identify(credential) }, space),
    signIn: createSignIn({
      clients: createAppClients({ key: credentials.ownerToken, earlier: (id) => agents.earlierClient(id) }),
      agentsOf: async () => agents,
      consoleUrl,
    }),
    accounts: null,
    info: { mode, limits, canTextPhones: photon !== null, stdio: stdioCommand() },
  });
  const apiUrl = await listenForAgents(api, port, closers);
  helpers.open(`${apiUrl.replace("localhost", "127.0.0.1")}/mcp`);
  return apiUrl;
}

/** Opens the API to programs on this computer, and returns its address. */
export async function listenForAgents(api: FastifyInstance, port: number, closers: Closer[]): Promise<string> {
  let held: { close(): Promise<void> } | null = null;
  // The API closes before the way to it, so that it can still answer what has reached it.
  closers.push(async () => held?.close(), () => api.close());
  held = await listenOnLocalhost(port, (wanted) => api.listen({ host: "127.0.0.1", port: wanted }));
  // listen() resolved on a TCP port, so the address is never a pipe name or null.
  const { port: opened } = api.server.address() as AddressInfo;
  return `http://localhost:${opened}`;
}
