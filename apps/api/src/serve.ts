import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { type AppInfo, type ProductCatalog, type PurchaseService, type StoreAccount, TEXT_AGENT } from "@browsernet/contracts";
import { openTextShopper, type PhotonOptions } from "@browsernet/texting";
import { openAgentRegistry } from "./agents.ts";
import { createApi } from "./api.ts";
import { OWNER_ID } from "./auth.ts";
import type { Credentials } from "./credentials.ts";
import { listenOnLocalhost } from "./loopback.ts";
import { openPhone, type Phone, type PhoneFiles } from "./phone.ts";
import type { SecretFile } from "./secret-file.ts";
import { createSignIn } from "./sign-in.ts";
import { openTextHelpers } from "./text-helpers.ts";

export const DEFAULT_API_PORT = 4100;
export const DEFAULT_CONSOLE_URL = "http://localhost:4200";
/** The agent that uses `agentKey` from the credentials file. */
const LOCAL_AGENT = { id: "agent-local", name: "Programs on this computer" };

type Closer = () => Promise<void>;

/** Closes in reverse order of opening, and carries on past a failure so that nothing is left running. */
export async function closeAll(closers: Closer[]): Promise<void> {
  const errors: unknown[] = [];
  for (const close of closers.toReversed()) {
    try {
      await close();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "Some parts of the stack did not close cleanly");
}

/** How an app that can only start a program on this computer runs the MCP server. */
function stdioCommand(): Omit<AppInfo["stdio"], "env"> {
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
  helperCommand?: string[];
  phoneFiles: PhoneFiles;
  /** Null when this BrowserNet cannot text phones. */
  photon: PhotonOptions | null;
  consoleUrl: string;
  port: number;
  closers: Closer[];
}

/** Opens the API on this computer only, and returns its address. */
export async function serve({ service, catalog, storeAccount, credentials, mode, limits, agentsFile, textsFile, helperFile, helperHome, helperCommand, phoneFiles, photon, consoleUrl, port, closers }: ServeOptions): Promise<string> {
  const agents = await openAgentRegistry({ file: agentsFile });
  closers.push(() => agents.close());
  await agents.adoptKey(LOCAL_AGENT.id, LOCAL_AGENT.name, credentials.agentKey);
  const helpers = await openTextHelpers({ agents, file: helperFile, home: helperHome, limits, mode, ...(helperCommand && { command: helperCommand }) });
  let phone: Phone | null = null;
  const texts = await openTextShopper({
    service,
    catalog,
    account: storeAccount,
    owner: { kind: "owner", id: OWNER_ID },
    limit: { perPurchase: limits.perPurchase, currency: limits.currency },
    agentName: (id) => agents.list().find((agent) => agent.id === id)?.name ?? (id === TEXT_AGENT.id ? TEXT_AGENT.name : "One of your agents"),
    helper: () => helpers.current(),
    phone: () => phone?.status() ?? null,
    store: textsFile,
  });
  closers.push(() => texts.close());
  phone = await openPhone({ texts, photon, files: phoneFiles, conversation: mode });
  closers.push(phone.close);
  let held: { close(): Promise<void> } | null = null;
  const api = createApi({
    service,
    catalog,
    storeAccount,
    texts,
    helpers,
    phone,
    agents,
    signIn: createSignIn({ agents, consoleUrl }),
    auth: { ownerToken: credentials.ownerToken, agentKeys: {}, findAgent: (credential) => agents.identify(credential) },
    info: { mode, limits, canTextPhones: photon !== null, stdio: stdioCommand() },
  });
  // The API closes before the way to it, so that it can still answer what has reached it.
  closers.push(async () => held?.close(), () => api.close());
  held = await listenOnLocalhost(port, (wanted) => api.listen({ host: "127.0.0.1", port: wanted }));
  // listen() resolved on a TCP port, so the address is never a pipe name or null.
  const { port: opened } = api.server.address() as AddressInfo;
  helpers.open(`http://127.0.0.1:${opened}/mcp`);
  return `http://localhost:${opened}`;
}
