import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { type AgentConnection, type AppInfo, ClaudeTaskSetupSchema, ConnectApprovalSchema, type ConnectRequest, IncomingTextSchema, type Purchase, type PurchaseState, quoteHash, type ServiceErrorCode, type StoreAccountStatus, PhoneSetupSchema, type TextConversation, TextHelperChoiceSchema, type TextHelpers } from "@browsernet/contracts";
import { consolePassword } from "@browsernet/contracts/console-key";
import { APP_INFO, auditFor, EMPTY_METRICS, type Fixtures, hostilePurchase, makeAgents, makeConnectRequests, makeFixtures, METRICS, receiptFor, STORE_ACCOUNTS } from "./fixtures.ts";

/** What the API says to something that is no phone number. */
export const NO_PHONE = "That is no phone number or email. Write the number with its country code, such as +1 415 555 0100.";

/** "down" drops the connection, "garbage" answers 200 with something that is not in the contracts. */
export type FakeMode = "normal" | "empty" | "down" | "garbage";

export interface FakeApi {
  url: string;
  token: string;
  mode: FakeMode;
  requests: { method: string; path: string; body: string }[];
  fixtures: Fixtures;
  info: AppInfo;
  account: StoreAccountStatus;
  agents: AgentConnection[];
  texts: TextConversation;
  helpers: TextHelpers;
  connectRequests: ConnectRequest[];
  find(id: string): Purchase;
  /** Changes the price behind a waiting purchase, as a new quote would. */
  requote(id: string): void;
  move(id: string, state: PurchaseState, change?: Partial<Purchase>): void;
  close(): Promise<void>;
}

const STATUS: Record<ServiceErrorCode, number> = { NOT_FOUND: 404, FORBIDDEN: 403, INVALID_REQUEST: 400, IDEMPOTENCY_CONFLICT: 409, QUOTE_CHANGED: 409, WRONG_STATE: 409, TOO_MANY_WAITING: 429, TOO_MANY_REQUESTS: 429 };

export const NEW_KEY = "bn_agent_a_key_that_is_shown_once";

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
}

export async function startFakeApi(options: { port?: number; token?: string } = {}): Promise<FakeApi> {
  const token = options.token ?? "owner_token_for_tests_only";
  const fixtures = makeFixtures();
  const hostile = hostilePurchase();
  fixtures.audits.set(hostile.id, { events: auditFor(hostile.id, ["draft", "quoted", "awaiting_approval"], Date.now() - 60_000), intact: false });
  const hidden = new Map([[hostile.id, hostile]]);

  const lookup = (id: string) => fixtures.purchases.find((purchase) => purchase.id === id) ?? hidden.get(id);
  const replace = (purchase: Purchase) => {
    if (hidden.has(purchase.id)) hidden.set(purchase.id, purchase);
    else fixtures.purchases = fixtures.purchases.map((other) => (other.id === purchase.id ? purchase : other));
  };

  const api: Omit<FakeApi, "url" | "close"> = {
    token,
    mode: "normal",
    requests: [],
    fixtures,
    info: APP_INFO,
    account: STORE_ACCOUNTS.connected,
    agents: makeAgents(),
    texts: { messages: [], working: false, answeredBy: null, phone: null },
    helpers: { chosen: null, available: [{ id: "claude-code", name: "Claude Code", kind: "program", problem: null, isListening: true, canBeWoken: false, app: null, trouble: null }] },
    connectRequests: makeConnectRequests(),
    find(id) {
      const purchase = lookup(id);
      if (!purchase) throw new Error(`no fixture ${id}`);
      return purchase;
    },
    requote(id) {
      const purchase = this.find(id);
      if (!purchase.quote) throw new Error("not quoted");
      const { totals, lines } = purchase.quote;
      const added = 700 * lines.reduce((count, line) => count + line.quantity, 0);
      const tax = Math.round(added * 0.08);
      const quote = {
        ...purchase.quote,
        lines: lines.map((line) => ({ ...line, unitPrice: line.unitPrice + 700 })),
        totals: { ...totals, subtotal: totals.subtotal + added, tax: totals.tax + tax, total: totals.total + added + tax },
      };
      replace({ ...purchase, quote, quoteHash: quoteHash(quote), updatedAt: new Date().toISOString() });
    },
    move(id, state, change = {}) {
      const purchase = this.find(id);
      replace({ ...purchase, ...change, state, updatedAt: new Date().toISOString() });
      const audit = fixtures.audits.get(id);
      if (!audit) return;
      const path = [...audit.events.map((event) => event.type.slice("state.".length) as PurchaseState), state];
      fixtures.audits.set(id, { ...audit, events: auditFor(id, path, Date.parse(purchase.createdAt)) });
    },
  };

  const json = (response: ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(body));
  };
  const fail = (response: ServerResponse, code: ServiceErrorCode) => json(response, STATUS[code], { error: { code, message: `fake ${code}` } });

  /** Everything except purchases and metrics. False when the path is something else. */
  function answerConnections(request: IncomingMessage, response: ServerResponse, path: string, body: string): boolean {
    const post = request.method === "POST";
    if (path === "/v1/app") json(response, 200, api.info);
    else if (path === "/v1/store-account") json(response, 200, api.account);
    else if (post && path === "/v1/store-account/connect") json(response, 200, (api.account = STORE_ACCOUNTS.connecting));
    else if (post && path === "/v1/store-account/disconnect") json(response, 200, (api.account = STORE_ACCOUNTS.disconnected));
    else if (post && path === "/v1/store-account/finish") json(response, 200, (api.account = STORE_ACCOUNTS.connected));
    else if (path === "/v1/texts") {
      if (post) {
        const { text } = IncomingTextSchema.parse(JSON.parse(body));
        api.texts = { ...api.texts, messages: [...api.texts.messages, { id: `txt_${api.texts.messages.length}`, at: new Date().toISOString(), from: "owner", text }], working: true };
      }
      json(response, post ? 202 : 200, api.texts);
    } else if (path === "/v1/texts/phone" && post) {
      const { owner } = PhoneSetupSchema.parse(JSON.parse(body));
      const problem = /\d{10}/.test(owner.replaceAll(" ", "")) ? null : NO_PHONE;
      if (problem === null) api.texts = { ...api.texts, phone: { state: "waiting", owner: "+1 ... 0100", number: "+14155550199", problem: null } };
      json(response, 200, { problem });
    } else if (path === "/v1/texts/phone/disconnect" && post) {
      api.texts = { ...api.texts, phone: null };
      json(response, 200, { problem: null });
    } else if (path === "/v1/texts/helpers") {
      const { id } = post ? TextHelperChoiceSchema.parse(JSON.parse(body)) : { id: api.helpers.chosen };
      if (id === null || api.helpers.available.some((option) => option.id === id && option.problem === null)) api.helpers = { ...api.helpers, chosen: id };
      json(response, 200, api.helpers);
    } else if (path === "/v1/texts/helpers/task" && post) {
      const { agentId, token: taskToken } = ClaudeTaskSetupSchema.parse(JSON.parse(body));
      const problem = taskToken.endsWith("wrong") ? "Claude did not let BrowserNet start its task." : null;
      if (problem === null) api.helpers = { ...api.helpers, available: api.helpers.available.map((option) => (option.id === agentId ? { ...option, canBeWoken: true } : option)) };
      json(response, 200, { problem });
    } else if (path === "/v1/agents" && !post) json(response, 200, api.mode === "empty" ? [] : api.agents);
    else if (path === "/v1/agents") {
      const { name } = JSON.parse(body) as { name: string };
      const agent: AgentConnection = { id: `agt_${api.agents.length}`, name, via: "key", connectedAt: new Date().toISOString(), lastUsedAt: null, disconnectedAt: null, signIns: [] };
      api.agents = [agent, ...api.agents];
      json(response, 201, { agent, key: NEW_KEY });
    } else if (path.startsWith("/v1/agents/")) {
      const id = path.split("/")[3];
      api.agents = api.agents.map((agent) => (agent.id === id ? { ...agent, disconnectedAt: new Date().toISOString() } : agent));
      const agent = api.agents.find((other) => other.id === id);
      if (agent) json(response, 200, agent);
      else fail(response, "NOT_FOUND");
    } else if (path.startsWith("/v1/connect-requests/")) {
      const [id, action] = path.split("/").slice(3);
      const found = api.connectRequests.find((other) => other.id === id);
      if (!found) fail(response, "NOT_FOUND");
      else if (!post) json(response, 200, found);
      else if (action === "approve" && !ConnectApprovalSchema.safeParse(JSON.parse(body)).success) fail(response, "INVALID_REQUEST");
      else {
        api.connectRequests = api.connectRequests.filter((other) => other !== found);
        json(response, 200, { returnTo: `${found.local ? "http" : "https"}://${found.returnsTo}/callback?${action === "approve" ? "code=one-time" : "error=access_denied"}&state=xyz` });
      }
    } else return false;
    return true;
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://fake");
    const body = await readBody(request);
    api.requests.push({ method: request.method ?? "", path: url.pathname, body });
    if (api.mode === "down") return void request.socket.destroy();
    if (request.headers.authorization !== `Bearer ${token}`) return json(response, 401, { error: { code: "UNAUTHORIZED", message: "no" } });
    if (api.mode === "garbage") return json(response, 200, { surprise: true });
    if (answerConnections(request, response, url.pathname, body)) return;
    if (url.pathname === "/v1/metrics") return json(response, 200, api.mode === "empty" ? EMPTY_METRICS : METRICS);
    if (url.pathname === "/v1/purchases") {
      const states = url.searchParams.get("state")?.split(",");
      const all = api.mode === "empty" ? [] : fixtures.purchases;
      const matching = all.filter((purchase) => !states || states.includes(purchase.state));
      return json(response, 200, matching.slice(0, Number(url.searchParams.get("limit") ?? 50)));
    }

    const [, id = "", action] = /^\/v1\/purchases\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname) ?? [];
    const purchase = lookup(id);
    if (!purchase) return fail(response, "NOT_FOUND");
    const audit = fixtures.audits.get(id) ?? { events: [], intact: true };
    if (request.method === "GET") {
      if (action === undefined) return json(response, 200, purchase);
      if (action === "audit") return json(response, 200, audit);
      const receipt = action === "receipt" ? receiptFor(purchase, audit.events) : null;
      return receipt ? json(response, 200, receipt) : fail(response, "WRONG_STATE");
    }
    if (action === "check") return json(response, 200, purchase);
    if (action === "retry") {
      if (purchase.state === "on_hold") api.move(id, "draft", { hold: null });
      return json(response, 200, api.find(id));
    }
    if (action === "claim") {
      const { orderId } = JSON.parse(body) as { orderId: string };
      const chosen = purchase.candidates.find(({ order }) => order.id === orderId);
      if (chosen === undefined) return fail(response, "WRONG_STATE");
      api.move(id, "confirmed", { order: chosen.order, handoff: null, candidates: [] });
      return json(response, 200, api.find(id));
    }
    if (action === "cancel" && (purchase.state === "handed_off" || purchase.state === "on_hold")) {
      api.move(id, "abandoned", { handoff: null, hold: null });
      return json(response, 200, api.find(id));
    }
    if (purchase.state !== "awaiting_approval" || !purchase.quote || !purchase.quoteHash) return fail(response, "WRONG_STATE");
    if (action === "decline") {
      api.move(id, "abandoned");
      return json(response, 200, api.find(id));
    }
    if (action === "approve") {
      const sent: unknown = JSON.parse(body);
      if (typeof sent !== "object" || sent === null || !("quoteHash" in sent)) return fail(response, "INVALID_REQUEST");
      if (sent.quoteHash !== purchase.quoteHash) return fail(response, "QUOTE_CHANGED");
      const now = new Date();
      api.move(id, "approved", {
        walletApprovalUrl: purchase.payer === "owner" ? null : "https://app.link.com/agents/spend/lsrq_1984",
        approval: {
          id: `apr_${id}`,
          quoteHash: purchase.quoteHash,
          merchantId: purchase.quote.merchantId,
          total: purchase.quote.totals.total,
          currency: purchase.quote.currency,
          approvedBy: "owner",
          approvedAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 600_000).toISOString(),
        },
      });
      return json(response, 200, api.find(id));
    }
    return fail(response, "NOT_FOUND");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return Object.assign(api, {
    url: `http://localhost:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const api = await startFakeApi({ port: 4100 });
  process.stdout.write(`Fake API with fixtures. Start the console with:\nBROWSERNET_API_URL=${api.url} BROWSERNET_OWNER_TOKEN=${api.token} npm run dev\nIts password is ${consolePassword(api.token)}\n`);
}
