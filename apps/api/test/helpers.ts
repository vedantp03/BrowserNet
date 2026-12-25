import { type IncomingHttpHeaders, request } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { onTestFinished } from "vitest";
import { CatalogError, type PhoneConnector, type Product, type ProductCatalog, type StoreAccount, type StoreAccountStatus, type TextConversation, type TextHelperChooser, type TextHelpers, type TextLine, type TextTurns } from "@browsernet/contracts";
import { type AgentRegistry, openAgentRegistry, type AgentRegistryOptions } from "../src/agents.ts";
import { type ApiOptions, createApi } from "../src/api.ts";
import { createAppClients } from "../src/app-clients.ts";
import { createSecretMemory } from "@browsernet/contracts/secret-file";
import { createSignIn } from "../src/sign-in.ts";
import { onlyOwner, type Space } from "../src/space.ts";
import { createFakeService, type FakeService, INTERNAL } from "./fake-service.ts";

export const OWNER_TOKEN = "owner-token-for-tests";
export const AGENT_KEY = "agent-key-for-tests";
export const OTHER_AGENT_KEY = "other-agent-key-for-tests";
export const AUTH = { ownerToken: OWNER_TOKEN, agentKeys: { [AGENT_KEY]: "agent-a", [OTHER_AGENT_KEY]: "agent-b" } };

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export const CONSOLE_URL = "http://localhost:4200";

export const PRODUCT: Product = {
  id: "gid://shopify/p/abc",
  title: "Wool socks",
  description: "Warm.",
  rating: null,
  choices: [{ name: "Size", values: [{ label: "M", available: true }] }],
  offers: [{ merchantId: "socks.myshopify.com", merchantName: "Socks", sku: "gid://shopify/ProductVariant/1", options: [{ name: "Size", label: "M" }], price: 999, currency: "USD", available: true, condition: "new", url: null, imageUrl: null, store: null }],
};

const STATUS: StoreAccountStatus = { state: "connected", signIn: null, connectedAt: "2026-01-01T00:00:00.000Z", expiresAt: null, deliverTo: "1 Test Street", manageUrl: null, problem: null };

const CONVERSATION: TextConversation = { messages: [{ id: "t1", at: "2026-01-01T00:00:00.000Z", from: "owner", text: "socks" }], working: true, answeredBy: null, phone: null };

const HELPERS: TextHelpers = { chosen: null, available: [{ id: "claude-code", name: "Claude Code", kind: "program", problem: null, isListening: true, canBeWoken: false, app: null, trouble: null }] };

/** Everything the API needs besides the service. `calls` names what was used of the catalog and the store account. */
export async function fakeParts(clock?: () => number, onSignIn?: AgentRegistryOptions["onSignIn"]): Promise<Omit<ApiOptions, "identify"> & { calls: string[]; agents: AgentRegistry; space: Omit<Space, "service"> }> {
  const calls: string[] = [];
  const answer = <T>(name: string, value: T) => async (): Promise<T> => {
    calls.push(name);
    return { ...value, ...INTERNAL };
  };
  const catalog: ProductCatalog = {
    search: answer("search", { products: [PRODUCT], nextCursor: null, notices: [] }),
    async lookup({ productId }) {
      calls.push("lookup");
      if (productId === "gone") throw new CatalogError("NOT_FOUND", "There is no such product");
      return PRODUCT;
    },
  };
  const storeAccount: StoreAccount = { status: answer("status", STATUS), connect: answer("connect", STATUS), disconnect: answer("disconnect", STATUS), finish: answer("finish", STATUS), onChange: () => () => undefined };
  const texts: TextLine = {
    conversation: () => {
      calls.push("conversation");
      return { ...CONVERSATION, ...INTERNAL };
    },
    receive: answer("receive", CONVERSATION),
  };
  const helpers: TextHelperChooser = { list: answer("helpers", HELPERS), choose: answer("choose", HELPERS), wakeByTask: answer("task", { problem: null }) };
  const events: Space["events"] = { subscribe: answer("events", { id: "sub_1", refreshBefore: "2026-01-02T00:00:00.000Z" }), unsubscribe: async () => void calls.push("no events") };
  const turns: TextTurns = { next: answer("next text", { isChosen: true, turn: null, isOver: false, isTaken: false }), answer: () => (calls.push("answer text"), true), heard: () => undefined };
  const phone: PhoneConnector = { connect: answer("phone", { problem: null }), disconnect: answer("no phone", { problem: null }) };
  const agents = await openAgentRegistry({ file: createSecretMemory(), ...(clock && { clock }), ...(onSignIn && { onSignIn }) });
  return {
    calls,
    agents,
    space: { catalog, storeAccount, texts, helpers, turns, events, phone, agents },
    signIn: createSignIn({ clients: createAppClients({ key: OWNER_TOKEN }), agentsOf: async () => agents, consoleUrl: CONSOLE_URL, ...(clock && { clock }) }),
    accounts: null,
    info: { mode: "live", canTextPhones: true, limits: { perPurchase: 200_000, perDay: 500_000, currency: "USD" }, stdio: { command: "node", args: ["mcp.ts"], keyVariable: "BROWSERNET_AGENT_KEY" } },
  };
}

export interface TestApi {
  app: FastifyInstance;
  service: FakeService;
  parts: Awaited<ReturnType<typeof fakeParts>>;
  log: string[];
}

export async function openApi(clock?: () => number, onSignIn?: AgentRegistryOptions["onSignIn"]): Promise<TestApi> {
  const service = createFakeService();
  const parts = await fakeParts(clock, onSignIn);
  const log: string[] = [];
  const identify = onlyOwner({ ...AUTH, findAgent: (credential) => parts.agents.identify(credential) }, { ...parts.space, service });
  const app = createApi({ ...parts, identify, log: (line) => log.push(line) });
  onTestFinished(() => app.close());
  return { app, service, parts, log };
}

export async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ host: "127.0.0.1", port: 0 });
  return (app.server.address() as AddressInfo).port;
}

export interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** Unlike fetch, this can send any Host header, and the same header more than once. */
export function rawRequest(port: number, path: string, headers: Record<string, string> | string[], method = "GET", body?: string): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: "127.0.0.1", port, path, method, headers, setHost: false, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}
