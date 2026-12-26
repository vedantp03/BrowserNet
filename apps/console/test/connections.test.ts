import { AgentNameSchema, Secret } from "@browsernet/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentApps, desktopConfig } from "../lib/agent-apps.ts";
import { type ApiProblem, createOwnerApi, type OwnerApi } from "../lib/api.ts";
import { type ApiSource, answerConnect, chooseHelper, connectPhone, connectStore, createKey, disconnectAgent, disconnectPhone, disconnectStore, sendText, wakeByTask } from "../lib/connections.ts";
import { type FakeApi, NEW_KEY, NO_PHONE, startFakeApi } from "./fake-api.ts";
import { APP_INFO, STDIO, STORE_ACCOUNTS } from "./fixtures.ts";

const headers = new Headers({ host: "localhost:4200", origin: "http://localhost:4200" });
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(values)) data.set(name, value);
  return data;
};

describe("connections against the API", () => {
  let fake: FakeApi;
  let source: ApiSource;
  beforeEach(async () => {
    fake = await startFakeApi();
    const api = createOwnerApi({ apiUrl: fake.url, ownerToken: new Secret(fake.token) });
    source = async () => ({ ok: true, api });
  });
  afterEach(() => fake.close());

  it("connects and disconnects the Shop account", async () => {
    expect(await disconnectStore(headers, source)).toEqual({ kind: "done", value: null });
    expect(fake.account.state).toBe("disconnected");
    expect(await connectStore(headers, source)).toEqual({ kind: "done", value: null });
    expect(fake.account.state).toBe("connecting");
  });

  it("goes on to Shop right away, unless there is a code to compare first or the address is none", async () => {
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const url = "https://accounts.shop.app/oauth/authorize?state=abc";
    for (const [signIn, value] of [
      [{ url, code: null, expiresAt }, url],
      [{ url, code: "WXYZ-2345", expiresAt }, null],
      [{ url: "https://owner:secret@shop.example/", code: null, expiresAt }, null],
    ] as const) {
      const api = createOwnerApi({ apiUrl: fake.url, ownerToken: new Secret(fake.token) });
      const answer = async () => ({ ok: true as const, data: { ...STORE_ACCOUNTS.connecting, signIn } });
      expect(await connectStore(headers, async () => ({ ok: true, api: { ...api, connectStore: answer } }))).toEqual({ kind: "done", value });
    }
  });

  it("makes a key under a name that fits, and hands it over once", async () => {
    expect(await createKey(headers, form({ name: "  Kitchen helper ", kind: "bearer" }), source)).toEqual({ kind: "done", value: `Authorization: Bearer ${NEW_KEY}` });
    expect(fake.agents[0]).toMatchObject({ name: "Kitchen helper", via: "key" });
    expect(await createKey(headers, form({ name: "Claude Desktop", kind: "desktop" }), source)).toEqual({ kind: "done", value: desktopConfig(STDIO, NEW_KEY) });
    for (const name of ["", "   ", "x".repeat(61), "two\nlines", "hidden\u202etext"]) expect((await createKey(headers, form({ name }), source)).kind, JSON.stringify(name)).toBe("refused");
    expect(fake.agents).toHaveLength(5);
  });

  it("connects the owner's phone with nothing but its number, and passes on what is wrong with it", async () => {
    expect(await connectPhone(headers, form({ owner: "my phone" }), source)).toEqual({ kind: "refused", message: NO_PHONE });
    expect(await connectPhone(headers, form({ owner: " " }), source)).toEqual({ kind: "refused", message: "Write your phone number." });
    expect(fake.texts.phone).toBeNull();
    expect(await connectPhone(headers, form({ owner: "+1 415 555 0100" }), source)).toEqual({ kind: "done", value: null });
    expect(fake.texts.phone?.state).toBe("waiting");
    expect(await disconnectPhone(headers, source)).toEqual({ kind: "done", value: null });
    expect(fake.texts.phone).toBeNull();
  });

  it("sends a text along with the latest message that the page showed", async () => {
    const sent = () => fake.requests.filter(({ method, path }) => method === "POST" && path === "/v1/texts").map(({ body }) => JSON.parse(body) as unknown);
    expect(await sendText(headers, form({ text: " wool socks ", seen: "" }), source)).toEqual({ kind: "done", value: null });
    expect(await sendText(headers, form({ text: "YES", seen: "msg_7" }), source)).toEqual({ kind: "done", value: null });
    expect(sent()).toEqual([{ text: "wool socks", seen: null }, { text: "YES", seen: "msg_7" }]);
    expect((await sendText(headers, form({ text: " ", seen: "msg_7" }), source)).kind).toBe("refused");
  });

  it("changes who answers, and says why when that agent is not ready", async () => {
    expect(await chooseHelper(headers, form({ helper: "claude-code" }), source)).toEqual({ kind: "done", value: null });
    expect(fake.helpers.chosen).toBe("claude-code");
    expect(await chooseHelper(headers, form({}), source)).toEqual({ kind: "done", value: null });
    expect(fake.helpers.chosen).toBeNull();
    fake.helpers = { chosen: null, available: [{ id: "claude-code", name: "Claude Code", kind: "program", problem: "Claude Code is not signed in.", isListening: true, canBeWoken: false, app: null, trouble: null }] };
    expect(await chooseHelper(headers, form({ helper: "claude-code" }), source)).toEqual({ kind: "refused", message: "Claude Code is not signed in." });
    expect(await chooseHelper(headers, form({ helper: "agt_gone" }), source)).toEqual({ kind: "refused", message: "This agent is not connected any more. Reload the page." });
    expect((await chooseHelper(headers, form({ helper: "" }), source)).kind).toBe("refused");
  });

  it("disconnects an agent", async () => {
    expect((await disconnectAgent(headers, form({ agentId: "agt_codex" }), source)).kind).toBe("done");
    expect(fake.agents.find(({ id }) => id === "agt_codex")?.disconnectedAt).not.toBeNull();
    expect((await disconnectAgent(headers, form({ agentId: "../app" }), source)).kind).toBe("refused");
    expect(await disconnectAgent(headers, form({ agentId: "agt_none" }), source)).toMatchObject({ kind: "refused", message: expect.stringContaining("no longer there") });
  });

  it("connects an app under a name, or as an agent it already knows", async () => {
    expect(await answerConnect(headers, form({ requestId: "cr_new", answer: "connect", name: "Codex" }), source)).toEqual({ kind: "done", value: { returnTo: "http://127.0.0.1:52001/callback?code=one-time&state=xyz", connected: true } });
    expect(await answerConnect(headers, form({ requestId: "cr_local", answer: "connect", agent: "agt_old", name: "ignored" }), source)).toMatchObject({ kind: "done" });
    expect(fake.requests.map(({ body }) => body)).toEqual(['{"name":"Codex"}', '{"agentId":"agt_old"}']);
    expect(await answerConnect(headers, form({ requestId: "cr_new", answer: "connect", name: "Codex" }), source)).toMatchObject({ kind: "refused", message: expect.stringContaining("Start again from the app") });
  });

  it("passes on whether it may answer the owner's texts, once the page has asked that", async () => {
    await answerConnect(headers, form({ requestId: "cr_new", answer: "connect", name: "Codex", asksAboutTexts: "yes", answersTexts: "yes" }), source);
    await answerConnect(headers, form({ requestId: "cr_local", answer: "connect", agent: "agt_old", asksAboutTexts: "yes" }), source);
    expect(fake.requests.map(({ body }) => body)).toEqual(['{"name":"Codex","answersTexts":true}', '{"agentId":"agt_old","answersTexts":false}']);
  });

  it("finds the task's address and token in whatever Claude gave to copy, and sends nothing else", async () => {
    const address = "https://api.anthropic.com/v1/claude_code/routines/trig_01AbC/fire";
    const token = `sk-ant-oat01-${"x".repeat(40)}`;
    const command = `curl -X POST ${address} \\\n  -H "Authorization: Bearer ${token}" -H "anthropic-version: 2026-10-21"`;
    for (const given of [
      { address, token },
      { address: ` ${address}\n`, token: `Bearer ${token}` },
      { address: command, token: "" },
      // What a phone has: the address of the task's page, or its ID.
      { address: "https://claude.ai/code/routines/trig_01AbC", token },
      { address: "BrowserNet texts https://claude.ai/code/routines/trig_01AbC?tab=runs#latest", token },
      { address: " trig_01AbC ", token },
      { address: "claude.ai/code/routines/trig_01AbC/", token },
      { address: "Claude.ai/code/routines/trig_01AbC.", token },
      { address: "“trig_01AbC”.", token },
      { address: token, token: "https://claude.ai/code/routines/trig_01AbC" },
    ]) {
      fake.requests.length = 0;
      expect(await wakeByTask(headers, form({ agentId: "agt_1", ...given }), source)).toEqual({ kind: "done", value: null });
      expect(fake.requests).toEqual([{ method: "POST", path: "/v1/texts/helpers/task", body: JSON.stringify({ agentId: "agt_1", address, token }) }]);
    }
    expect(await wakeByTask(headers, form({ agentId: "agt_1", address, token: `${token}wrong` }), source)).toEqual({ kind: "refused", message: "Claude did not let BrowserNet start its task." });
    fake.requests.length = 0;
    for (const bad of ["https://evil.example/v1/claude_code/routines/trig_1/fire", "http://api.anthropic.com/v1/claude_code/routines/trig_1/fire", "https://api.anthropic.com.evil.example/v1/claude_code/routines/trig_1/fire", "https://api.anthropic.com/v1/messages/fire", `${address}/more`, "https://claude.ai.evil.example/code/routines/trig_1", "http://claude.ai/code/routines/trig_1", "https://claude.ai/code/routines", "https://claude.ai/code/session_01AbC", "my trig_1 task", "https://claude.ai/code/routines/trig_1…", "https://claude.ai/code/routines/trig_1...", "https://evil.example/claude.ai/code/routines/trig_1", "notclaude.ai/code/routines/trig_1"]) {
      expect(await wakeByTask(headers, form({ agentId: "agt_1", address: bad, token }), source), bad).toMatchObject({ kind: "refused", message: expect.stringContaining("not a link to a task in Claude") });
    }
    expect(await wakeByTask(headers, form({ agentId: "agt_1", address, token: "hunter2" }), source)).toMatchObject({ kind: "refused", message: expect.stringContaining("not a token") });
    expect(await wakeByTask(headers, form({ agentId: "agt_1", address: "", token }), source)).toMatchObject({ kind: "refused", message: expect.stringMatching(/^The link to the task is missing\./) });
    // One that never ends may not keep everybody else waiting.
    const before = performance.now();
    for (const field of ["token", "address"]) expect(await wakeByTask(headers, form({ agentId: "agt_1", address, token, [field]: `x${"\n".repeat(60_000)}trig_1 x` }), source)).toMatchObject({ kind: "refused", message: expect.stringContaining("too long") });
    expect(performance.now() - before).toBeLessThan(500);
    // The first field first.
    for (const given of [{ address, token: " " }, { address: "", token: "" }]) expect(await wakeByTask(headers, form({ agentId: "agt_1", ...given }), source)).toMatchObject({ kind: "refused", message: expect.stringMatching(/^The token is missing\./) });
    expect(fake.requests).toEqual([]);
  });

  it("only connects on a clear yes", async () => {
    expect(await answerConnect(headers, form({ requestId: "cr_new", name: "Codex" }), source)).toMatchObject({ kind: "done", value: { connected: false, returnTo: expect.stringContaining("error=access_denied") } });
    expect(await answerConnect(headers, form({ requestId: "cr_local", answer: "connect", name: "" }), source)).toMatchObject({ kind: "refused" });
    expect(await answerConnect(headers, form({ requestId: "cr_local", answer: "connect", agent: "a/b" }), source)).toMatchObject({ kind: "refused" });
    expect(fake.requests.map(({ path }) => path)).toEqual(["/v1/connect-requests/cr_new/decline"]);
  });
});

describe("requests that must never reach the API", () => {
  it.each<[string, Record<string, string>]>([
    ["another site", { host: "localhost:4200", origin: "https://evil.example" }],
    ["a rebound name", { host: "evil.example", origin: "http://evil.example" }],
    ["no origin", { host: "localhost:4200" }],
  ])("from %s", async (_name, values) => {
    const source = vi.fn<ApiSource>(async () => {
      throw new Error("the API was contacted");
    });
    const foreign = new Headers(values);
    const good = form({ agentId: "agt_1", name: "Codex", requestId: "cr_new", answer: "connect", text: "YES", helper: "claude-code", projectId: "pho_prj_1", apiKey: "k", owner: "+14155550177", address: "https://api.anthropic.com/v1/claude_code/routines/trig_1/fire", token: `sk-ant-oat01-${"x".repeat(40)}` });
    for (const result of [await connectStore(foreign, source), await disconnectStore(foreign, source), await createKey(foreign, good, source), await disconnectAgent(foreign, good, source), await answerConnect(foreign, good, source), await sendText(foreign, good, source), await chooseHelper(foreign, good, source), await connectPhone(foreign, good, source), await disconnectPhone(foreign, source), await wakeByTask(foreign, good, source)]) {
      expect(result).toMatchObject({ kind: "refused", message: expect.stringContaining("did not come from") });
    }
    expect(source).not.toHaveBeenCalled();
  });

  it("never reports a problem as done", async () => {
    const problems: ApiProblem[] = [{ kind: "service", code: "FORBIDDEN" }, { kind: "unauthorized" }, { kind: "unreachable" }, { kind: "unexpected", status: 500 }];
    for (const problem of problems) {
      const refuse = async () => ({ ok: false, problem }) as const;
      const api = new Proxy({} as OwnerApi, { get: () => refuse });
      const source: ApiSource = async () => ({ ok: true, api });
      expect((await connectStore(headers, source)).kind).toBe("refused");
      expect((await answerConnect(headers, form({ requestId: "cr_new", answer: "connect", name: "Codex" }), source)).kind).toBe("refused");
    }
    expect(await connectStore(headers, async () => ({ ok: false, problem: { kind: "token_missing" } }))).toMatchObject({ kind: "refused" });
    expect(await connectStore(headers, async () => ({ ok: false, problem: { kind: "signed_out" } }))).toMatchObject({ kind: "refused", message: expect.stringContaining("sign in again") });
  });
});

describe("setup steps", () => {
  const apps = agentApps(APP_INFO);

  it("put the address of this BrowserNet into every way to connect by address", () => {
    for (const { id, steps, key } of apps) {
      const text = steps.map(({ copy, link }) => `${copy ?? ""} ${link ? decodeURIComponent(link.href) : ""}`).join(" ");
      if (key !== "desktop") expect(text, id).toContain(APP_INFO.mcpUrl);
    }
  });

  it("send people to Claude and ChatGPT only when those can reach BrowserNet", () => {
    const mcpUrl = "https://browsernet.example/mcp";
    const [claude, chatgpt] = agentApps({ mcpUrl, stdio: null, hasAccounts: false });
    expect([claude?.steps, chatgpt?.steps].map((steps) => steps?.flatMap(({ copy, link }) => copy ?? link?.href ?? []))).toEqual([
      ["https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=BrowserNet&connectorUrl=https%3A%2F%2Fbrowsernet.example%2Fmcp", mcpUrl, "/texts"],
      ["https://chatgpt.com/plugins", mcpUrl, expect.stringContaining("text.received")],
    ]);
    expect(apps.map(({ id }) => id)).not.toContain("claude");
  });

  it("begin with what works in any browser, and then the one command, where BrowserNet does not start agents itself", () => {
    const online = agentApps({ mcpUrl: "https://browsernet.example/mcp", stdio: null, hasAccounts: true });
    expect(online.slice(0, 3).map(({ id }) => id)).toEqual(["claude", "chatgpt", "by-text"]);
    const [first] = agentApps({ mcpUrl: "http://localhost:4100/mcp", stdio: null, hasAccounts: true });
    expect(first?.id).toBe("by-text");
    expect(online[2]).toMatchObject({ name: "Claude Code, Codex, OpenCode or OpenClaw", hint: "One line, once. Shops for you and answers your texts" });
    expect(online[2]?.steps[0]?.copy).toBe("curl -fsSL https://browsernet.example/agent.mjs -o ~/browsernet-agent.mjs && node ~/browsernet-agent.mjs --stay");
    expect(apps.map(({ id }) => id)).not.toContain("by-text");
  });

  it("give links that hold a readable configuration", () => {
    const href = (id: string) => apps.find((app) => app.id === id)?.steps.find(({ link }) => link)?.link?.href ?? "";
    const cursor = new URL(href("cursor"));
    expect(JSON.parse(Buffer.from(cursor.searchParams.get("config") ?? "", "base64").toString("utf8"))).toEqual({ url: APP_INFO.mcpUrl });
    expect(cursor.searchParams.get("name")).toBe("browsernet");
    expect(JSON.parse(decodeURIComponent(href("vscode").split("?")[1] ?? ""))).toEqual({ name: "browsernet", type: "http", url: APP_INFO.mcpUrl });
  });

  it("give Claude Desktop a complete settings file", () => {
    expect(JSON.parse(desktopConfig(STDIO, "the-key"))).toEqual({
      mcpServers: { browsernet: { command: STDIO.command, args: STDIO.args, env: { BROWSERNET_API_URL: "http://localhost:4100", BROWSERNET_AGENT_KEY: "the-key" } } },
    });
  });

  it("leave out an app that starts a program when BrowserNet runs somewhere else", async () => {
    const elsewhere = { ...APP_INFO, stdio: null };
    expect(agentApps(elsewhere).map(({ id }) => id)).toEqual(apps.map(({ id }) => id).filter((id) => id !== "claude-desktop"));
    const createAgentKey = vi.fn<OwnerApi["createAgentKey"]>();
    const api = { info: async () => ({ ok: true, data: elsewhere }), createAgentKey } as Partial<OwnerApi> as OwnerApi;
    expect((await createKey(headers, form({ name: "Claude Desktop", kind: "desktop" }), async () => ({ ok: true, api }))).kind).toBe("refused");
    expect(createAgentKey).not.toHaveBeenCalled();
  });

  it("offer apps that run elsewhere only when they can reach BrowserNet", () => {
    const mcpUrl = "https://browsernet.example/mcp";
    const onInternet = agentApps({ mcpUrl, stdio: null, hasAccounts: false });
    expect(onInternet.slice(0, 2).map(({ id }) => id)).toEqual(["claude", "chatgpt"]);
    for (const { id, steps } of onInternet) expect(steps.map(({ copy, link }) => `${copy ?? ""} ${link ? decodeURIComponent(link.href) : ""}`).join(" "), id).toContain(mcpUrl);
    expect(apps.map(({ id }) => id)).not.toContain("chatgpt");
  });

  it("suggest names that the API accepts", () => {
    for (const { name } of apps) expect(AgentNameSchema.safeParse(name).success).toBe(true);
  });
});
