import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OAuthClientProvider, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { openAgentRegistry } from "../src/agents.ts";
import { createAppClients } from "../src/app-clients.ts";
import { createSecretFile, createSecretMemory } from "@browsernet/contracts/secret-file";
import { AGENT_KEY, bearer, CONSOLE_URL, listen, openApi, OWNER_TOKEN, rawRequest, type TestApi } from "./helpers.ts";

const RETURN_TO = "http://localhost:33418/callback";
const owner = bearer(OWNER_TOKEN);
const HOST = "http://localhost";
const HERE = { origin: { returnsTo: "localhost:33418", local: true }, at: Date.now(), wantsTexts: false };
const form = { "content-type": "application/x-www-form-urlencoded" };
const TokensSchema = z.object({ access_token: z.string(), refresh_token: z.string(), expires_in: z.number(), token_type: z.literal("Bearer"), scope: z.string() });

/** An agent app that does each step of the sign-in by hand, so that a test can do one of them wrong. */
function appFor({ app }: TestApi) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return {
    verifier,
    async register(redirectUris: unknown = [RETURN_TO], name: unknown = "Claude Code") {
      const response = await app.inject({ method: "POST", url: "/oauth/register", payload: { redirect_uris: redirectUris, client_name: name } });
      return { status: response.statusCode, body: response.json<Record<string, unknown>>() };
    },
    authorize(clientId: string, changes: Record<string, string | undefined> = {}) {
      const params = { response_type: "code", client_id: clientId, redirect_uri: RETURN_TO, code_challenge: challenge, code_challenge_method: "S256", state: "st&te=1", resource: `${HOST}/mcp`, ...changes };
      const query = new URLSearchParams(Object.entries(params).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])));
      return app.inject({ url: `/oauth/authorize?${query.toString()}` });
    },
    async decide(id: string, action: "approve" | "decline", payload?: Record<string, unknown>) {
      return app.inject({ method: "POST", url: `/v1/connect-requests/${id}/${action}`, headers: owner, ...(payload && { payload }) });
    },
    token(fields: Record<string, string>) {
      return app.inject({ method: "POST", url: "/oauth/token", headers: form, payload: new URLSearchParams(fields).toString() });
    },
  };
}

const requestIdIn = (location: unknown): string => String(location).slice(`${CONSOLE_URL}/connect/`.length);

async function reachCode(api: TestApi, approval: Record<string, unknown> = { name: "My Claude" }) {
  const app = appFor(api);
  const clientId = String((await app.register()).body["client_id"]);
  const id = requestIdIn((await app.authorize(clientId)).headers.location);
  const { returnTo } = (await app.decide(id, "approve", approval)).json<{ returnTo: string }>();
  const code = new URL(returnTo).searchParams.get("code") ?? "";
  const fields = { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: RETURN_TO, code_verifier: app.verifier };
  return { app, clientId, returnTo, fields };
}

async function signIn(api: TestApi, approval?: Record<string, unknown>) {
  const reached = await reachCode(api, approval);
  return { ...reached, tokens: TokensSchema.parse((await reached.app.token(reached.fields)).json()) };
}

const mayShop = async ({ app }: TestApi, token: string): Promise<boolean> => (await app.inject({ url: "/v1/purchases", headers: bearer(token) })).statusCode === 200;

describe("signing in as an agent app", () => {
  it("leads from the address alone to a token that may shop but never approve", async () => {
    const api = await openApi();
    const challenge = await api.app.inject({ method: "POST", url: "/mcp", payload: {} });
    expect(challenge.statusCode).toBe(401);
    expect(challenge.headers["www-authenticate"]).toBe(`Bearer resource_metadata="${HOST}/.well-known/oauth-protected-resource/mcp", scope="purchases"`);
    const resource = (await api.app.inject("/.well-known/oauth-protected-resource/mcp")).json();
    expect(resource).toMatchObject({ resource: `${HOST}/mcp`, authorization_servers: [HOST] });
    expect((await api.app.inject("/.well-known/oauth-authorization-server")).json()).toMatchObject({ issuer: HOST, code_challenge_methods_supported: ["S256"], registration_endpoint: `${HOST}/oauth/register` });

    const { tokens, returnTo } = await signIn(api);
    const back = new URL(returnTo);
    expect(`${back.origin}${back.pathname}`).toBe(RETURN_TO);
    expect([back.searchParams.get("state"), back.searchParams.get("iss")]).toEqual(["st&te=1", HOST]);
    expect(tokens).toMatchObject({ expires_in: 3600, scope: "purchases" });

    expect(await mayShop(api, tokens.access_token)).toBe(true);
    const [agent] = api.parts.agents.list();
    expect(agent).toMatchObject({ name: "My Claude", via: "sign_in", disconnectedAt: null, lastUsedAt: expect.any(String) });
    expect(api.service.calls.at(-1)?.args[0]).toEqual({ kind: "agent", id: agent?.id });
    for (const url of ["/v1/purchases/pur_1/approve", "/v1/agents", "/v1/purchases/pur_1/check"]) {
      expect((await api.app.inject({ method: "POST", url, headers: bearer(tokens.access_token), payload: {} })).statusCode, url).toBe(403);
    }
    // A refresh token is only good for new tokens.
    expect(await mayShop(api, tokens.refresh_token)).toBe(false);
  });

  it("shows the owner who asks and where the permission would go", async () => {
    const api = await openApi();
    const app = appFor(api);
    for (const [uri, returnsTo, local] of [
      [RETURN_TO, "localhost:33418", true],
      ["https://vscode.dev/redirect", "vscode.dev", false],
      ["cursor://anysphere.cursor-mcp/oauth/callback", "cursor:", true],
      ["com.example.app:/back", "com.example.app:", true],
    ] as const) {
      const clientId = String((await app.register([uri], "  Evil\n\u202eApp \u0007 ")).body["client_id"]);
      const id = requestIdIn((await app.authorize(clientId, { redirect_uri: uri })).headers.location);
      const shown = await api.app.inject({ url: `/v1/connect-requests/${id}`, headers: owner });
      expect(shown.json()).toMatchObject({ id, appName: "Evil App", returnsTo, local, earlier: [] });
    }
    expect((await app.register([RETURN_TO], "\u200b")).body["client_name"]).toBe("Unnamed app");
    expect((await app.register([RETURN_TO], 7)).body["client_name"]).toBe("Unnamed app");
  });

  it("only lets an app answer the texts that has asked for that, and the owner sees it before they agree", async () => {
    const api = await openApi();
    const app = appFor(api);
    const metadata = (await api.app.inject("/.well-known/oauth-authorization-server")).json<{ scopes_supported: string[] }>();
    // Many apps ask for everything that is on offer.
    expect(metadata.scopes_supported).toEqual(["purchases"]);
    const clientId = String((await app.register()).body["client_id"]);
    for (const [scope, wantsTexts, granted] of [
      [undefined, false, "purchases"],
      ["purchases", false, "purchases"],
      ["purchases nontexts", false, "purchases"],
      ["purchases texts", true, "purchases texts"],
    ] as const) {
      const id = requestIdIn((await app.authorize(clientId, { scope })).headers.location);
      expect((await api.app.inject({ url: `/v1/connect-requests/${id}`, headers: owner })).json(), scope).toMatchObject({ wantsTexts });
      const { returnTo } = (await app.decide(id, "approve", { name: `Agent ${scope ?? ""}` })).json<{ returnTo: string }>();
      const code = new URL(returnTo).searchParams.get("code") ?? "";
      const tokens = (await app.token({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: RETURN_TO, code_verifier: app.verifier })).json();
      expect(tokens, scope).toMatchObject({ scope: granted });
      expect((await app.token({ grant_type: "refresh_token", refresh_token: TokensSchema.parse(tokens).refresh_token, client_id: clientId })).json(), scope).toMatchObject({ scope: granted });
    }
  });

  it("says whether the app is one that can be woken, by the address that it returns to alone", async () => {
    const api = await openApi();
    const app = appFor(api);
    for (const [address, wakeable] of [["https://claude.ai/api/mcp/auth_callback", "claude"], ["https://chatgpt.com/connector/oauth/1", "chatgpt"], ["https://claude.ai.evil.example/", null], ["https://constructor/", null], ["http://localhost:33418/claude.ai", null]] as const) {
      const clientId = String((await app.register([address], "Claude")).body["client_id"]);
      const id = requestIdIn((await app.authorize(clientId, { redirect_uri: address })).headers.location);
      expect((await api.app.inject({ url: `/v1/connect-requests/${id}`, headers: owner })).json(), address).toMatchObject({ app: wakeable });
    }
  });

  it("reports whether the owner lets it answer their texts, whatever the app has asked for", async () => {
    const heard: unknown[] = [];
    const api = await openApi(undefined, async ({ name }, allowed) => void heard.push([name, allowed]));
    for (const answersTexts of [true, false, undefined]) expect((await signIn(api, { name: `Claude ${answersTexts}`, ...(answersTexts !== undefined && { answersTexts }) })).tokens).toMatchObject({ scope: "purchases" });
    expect(heard).toEqual([true, false, undefined].map((answersTexts) => [`Claude ${answersTexts}`, { wantsTexts: false, answersTexts }]));
  });

  it("registers no address that could run a script or belongs to an unprotected site", async () => {
    const app = appFor(await openApi());
    for (const uri of ["http://evil.example/cb", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "ftp://a.b/c", "about:blank", "https://user:pw@a.example/", "https://a.example/#x", "http://localhost.evil.example/", `https://claude.ai.${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.example/`, "nonsense", ""]) {
      const { status, body } = await app.register([uri]);
      expect([status, body["error"]], uri).toEqual([400, "invalid_redirect_uri"]);
    }
    for (const list of [[], null, "https://a.example", Array.from({ length: 11 }, () => RETURN_TO)]) expect((await app.register(list)).status).toBe(400);
  });

  it("never sends the browser to an address that the app did not register", async () => {
    const api = await openApi();
    const app = appFor(api);
    const clientId = String((await app.register()).body["client_id"]);
    for (const uri of ["https://evil.example/", "http://localhost:33418/other", "http://127.0.0.1:33418/callback", "http://localhost:33418/callback?x=1", undefined]) {
      const response = await app.authorize(clientId, { redirect_uri: uri });
      expect(response.statusCode, uri).toBe(400);
      expect(response.headers.location).toBeUndefined();
      expect(response.headers["content-type"]).toContain("text/plain");
    }
    expect((await app.authorize("app_unknown")).statusCode).toBe(400);
    // The port of a program on this computer changes from one start to the next.
    expect((await app.authorize(clientId, { redirect_uri: "http://localhost:50123/callback" })).headers.location).toContain(`${CONSOLE_URL}/connect/`);
  });

  it("stops at the app's other mistakes without asking the owner, and without leading the browser anywhere", async () => {
    const api = await openApi();
    const app = appFor(api);
    const clientId = String((await app.register()).body["client_id"]);
    for (const [changes, says] of [
      [{ response_type: "token" }, "a kind of sign-in that BrowserNet does not have"],
      [{ code_challenge: undefined }, "a kind of sign-in that BrowserNet does not have"],
      [{ code_challenge_method: "plain" }, "a kind of sign-in that BrowserNet does not have"],
      [{ resource: "https://other.example/mcp" }, "another address than the one of this BrowserNet"],
    ] as const) {
      const response = await app.authorize(clientId, changes);
      expect(response.statusCode, says).toBe(400);
      expect(response.headers.location).toBeUndefined();
      expect(response.headers["content-type"]).toContain("text/plain");
      expect(response.body).toContain(says);
    }
  });

  it("needs the owner, once, within ten minutes", async () => {
    let now = Date.now();
    const api = await openApi(() => now);
    const app = appFor(api);
    const clientId = String((await app.register()).body["client_id"]);
    const ask = async () => requestIdIn((await app.authorize(clientId)).headers.location);

    const declined = await ask();
    const { returnTo } = (await app.decide(declined, "decline")).json<{ returnTo: string }>();
    expect(Object.fromEntries(new URL(returnTo).searchParams)).toEqual({ error: "access_denied", state: "st&te=1", iss: HOST });
    expect((await app.decide(declined, "approve", { name: "X" })).statusCode).toBe(404);

    const late = await ask();
    now += 10 * 60_000;
    expect((await app.decide(late, "approve", { name: "X" })).statusCode).toBe(404);

    const open = await ask();
    for (const payload of [{}, { name: "" }, { name: "a\nb" }, { name: "X", agentId: "y" }]) expect((await app.decide(open, "approve", payload)).statusCode).toBe(400);
    expect((await app.decide(open, "approve", { agentId: "agent-local" })).statusCode).toBe(404);
    expect((await app.decide(open, "approve", { name: "X" })).statusCode).toBe(200);
    expect(api.parts.agents.list()).toEqual([]);
  });

  it("gives tokens for a code only to the app that asked, and only once", async () => {
    const api = await openApi();
    for (const wrong of [{ code_verifier: "a".repeat(43) }, { client_id: "app_other" }, { redirect_uri: "http://localhost:1/callback" }, { code: "made-up" }]) {
      const { app, fields } = await reachCode(api);
      const response = await app.token({ ...fields, ...wrong });
      expect([response.statusCode, response.json<{ error: string }>().error], JSON.stringify(wrong)).toEqual([400, "invalid_grant"]);
      // One wrong attempt uses the code up. A made-up code uses up nothing.
      if (!("code" in wrong)) expect((await app.token(fields)).statusCode).toBe(400);
    }
    expect(api.parts.agents.list()).toEqual([]);

    const { app, fields, tokens } = await signIn(api);
    expect((await app.token(fields)).json()).toMatchObject({ error: "invalid_grant" });
    // Somebody else has seen the code, so what it gave is taken back.
    expect(await mayShop(api, tokens.access_token)).toBe(false);
  });

  it("takes the tokens back when a code is used twice at the same moment", async () => {
    const api = await openApi();
    const { app, fields } = await reachCode(api);
    const answers = await Promise.all([app.token(fields), app.token(fields), app.token(fields)]);
    expect(answers.map(({ statusCode }) => statusCode).toSorted()).toEqual([200, 400, 400]);
    const given = TokensSchema.parse(answers.find(({ statusCode }) => statusCode === 200)?.json());
    expect(await mayShop(api, given.access_token)).toBe(false);
  });

  it("does not let somebody who only saw the code sign the app out", async () => {
    const api = await openApi();
    const { app, fields, tokens } = await signIn(api);
    expect((await app.token({ ...fields, code_verifier: "a".repeat(43) })).statusCode).toBe(400);
    expect(await mayShop(api, tokens.access_token)).toBe(true);
  });

  it("does not need the address again, and refuses a field that comes twice", async () => {
    const api = await openApi();
    const { app, fields } = await reachCode(api);
    const twice = `${new URLSearchParams(fields).toString()}&code=other`;
    expect((await api.app.inject({ method: "POST", url: "/oauth/token", headers: form, payload: twice })).json()).toMatchObject({ error: "invalid_request" });
    const { redirect_uri: _, ...rest } = fields;
    expect((await app.token(rest)).statusCode).toBe(200);
  });

  it("does not undo a disconnect that came after the owner's yes", async () => {
    const api = await openApi();
    await signIn(api);
    const [agent] = api.parts.agents.list();
    const { app, fields } = await reachCode(api, { agentId: agent?.id });
    await api.parts.agents.disconnect(agent?.id ?? "");
    expect((await app.token(fields)).statusCode).toBe(400);
    expect(api.parts.agents.list()[0]?.disconnectedAt).not.toBeNull();
  });

  it("lets a code expire", async () => {
    let now = Date.now();
    const api = await openApi(() => now);
    const { app, fields } = await reachCode(api);
    now += 2 * 60_000;
    expect((await app.token(fields)).statusCode).toBe(400);
  });

  it("answers bad token requests in the OAuth form", async () => {
    const api = await openApi();
    const { app } = await reachCode(api);
    expect((await app.token({ grant_type: "password" })).json()).toMatchObject({ error: "unsupported_grant_type" });
    expect((await app.token({ grant_type: "authorization_code" })).json()).toMatchObject({ error: "invalid_request" });
    expect((await app.token({})).json()).toMatchObject({ error: "invalid_request" });
    expect((await api.app.inject({ method: "POST", url: "/oauth/revoke", headers: form, payload: "" })).statusCode).toBe(400);
    // A plain web form on another site can send this type, so it must not reach anything else.
    expect((await api.app.inject({ method: "POST", url: "/v1/agents", headers: { ...owner, ...form }, payload: "name=x" })).statusCode).toBe(415);
    expect((await api.app.inject({ method: "POST", url: "/oauth/register", headers: { "content-type": "text/plain" }, payload: "{}" })).statusCode).toBe(415);
    for (const payload of ["{", JSON.stringify({ client_name: "x".repeat(20_000) })]) {
      const refused = await api.app.inject({ method: "POST", url: "/oauth/register", headers: { "content-type": "application/json" }, payload });
      expect(refused.json()).toEqual({ error: "invalid_request", error_description: expect.any(String) });
    }
  });
});

describe("staying signed in", () => {
  it("renews tokens, tolerates a lost answer, and stops a stolen refresh token", async () => {
    let now = Date.now();
    const api = await openApi(() => now);
    const { app, clientId, tokens } = await signIn(api);
    const refresh = (token: string, client = clientId) => app.token({ grant_type: "refresh_token", refresh_token: token, client_id: client });

    now += 60 * 60_000;
    expect(await mayShop(api, tokens.access_token)).toBe(false);
    expect((await refresh(tokens.refresh_token, "app_other")).statusCode).toBe(400);
    const second = TokensSchema.parse((await refresh(tokens.refresh_token)).json());
    now += 30_000;
    const repeated = TokensSchema.parse((await refresh(tokens.refresh_token)).json());
    expect([await mayShop(api, second.access_token), await mayShop(api, repeated.access_token)]).toEqual([true, true]);
    expect(api.parts.agents.list()).toHaveLength(1);

    now += 60_000;
    expect((await refresh(tokens.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
    expect([await mayShop(api, second.access_token), await mayShop(api, repeated.access_token)]).toEqual([false, false]);
    expect((await refresh(second.refresh_token)).statusCode).toBe(400);
    expect(api.parts.agents.list()[0]?.disconnectedAt).not.toBeNull();
  });

  it("lets an app that never got the answer to its renewal try again much later, and no thief after that", async () => {
    let now = Date.now();
    const api = await openApi(() => now);
    const { app, clientId, tokens } = await signIn(api);
    const refresh = (token: string) => app.token({ grant_type: "refresh_token", refresh_token: token, client_id: clientId });
    // A computer wakes up for a moment, renews its sign-in, and is asleep again before the answer is there.
    await refresh(tokens.refresh_token);
    now += 8 * 60 * 60_000;
    const second = TokensSchema.parse((await refresh(tokens.refresh_token)).json());
    expect(await mayShop(api, second.access_token)).toBe(true);
    now += 30_000;
    // Another window of the same app does the same just after.
    expect((await refresh(tokens.refresh_token)).statusCode).toBe(200);
    now += 40_000;
    expect((await refresh(tokens.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
    expect(await mayShop(api, second.access_token)).toBe(false);
  });

  it("recognizes a stolen refresh token however often it was renewed", async () => {
    const api = await openApi();
    const { app, clientId, tokens } = await signIn(api);
    const refresh = (token: string) => app.token({ grant_type: "refresh_token", refresh_token: token, client_id: clientId });
    let stolen = tokens.refresh_token;
    for (let i = 0; i < 60; i++) stolen = TokensSchema.parse((await refresh(stolen)).json()).refresh_token;
    // The app comes back with the one it still has. Its successor was used, so no lost answer explains that.
    expect((await refresh(tokens.refresh_token)).statusCode).toBe(400);
    expect((await refresh(stolen)).statusCode).toBe(400);
    expect(api.parts.agents.list()[0]?.disconnectedAt).not.toBeNull();
  });

  it("does not let a busy computer sign out another one", async () => {
    const api = await openApi();
    const first = await signIn(api);
    const second = await signIn(api, { agentId: api.parts.agents.list()[0]?.id });
    let token = second.tokens.refresh_token;
    for (let i = 0; i < 60; i++) token = TokensSchema.parse((await second.app.token({ grant_type: "refresh_token", refresh_token: token, client_id: second.clientId })).json()).refresh_token;
    expect(await mayShop(api, first.tokens.access_token)).toBe(true);
    expect((await first.app.token({ grant_type: "refresh_token", refresh_token: first.tokens.refresh_token, client_id: first.clientId })).statusCode).toBe(200);
  });

  it("tells an app that it has forgotten to register again, and holds a renewal to its own address", async () => {
    const { app } = await signIn(await openApi());
    expect((await app.token({ grant_type: "refresh_token", refresh_token: "bn_refresh_x", client_id: "app_unknown" })).json()).toMatchObject({ error: "invalid_client" });
    const api = await openApi();
    const { app: known, clientId, tokens } = await signIn(api);
    const elsewhere = { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId, resource: "https://other.example/mcp" };
    expect((await known.token(elsewhere)).json()).toMatchObject({ error: "invalid_target" });
  });

  it("forgets a sign-in that was not used for 90 days", async () => {
    let now = Date.now();
    const api = await openApi(() => now);
    const { app, clientId, tokens } = await signIn(api);
    now += 90 * 24 * 60 * 60_000;
    // The owner is not told that it is connected when it no longer is, even before it tries.
    expect(api.parts.agents.list()[0]?.disconnectedAt).toBe(new Date(now).toISOString());
    expect((await app.token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId })).statusCode).toBe(400);
  });

  it("ends when the app signs out or the owner disconnects it, at once", async () => {
    const api = await openApi();
    const first = await signIn(api);
    expect((await api.app.inject({ method: "POST", url: "/oauth/revoke", headers: form, payload: `token=${first.tokens.refresh_token}&client_id=${first.clientId}` })).statusCode).toBe(200);
    expect(await mayShop(api, first.tokens.access_token)).toBe(false);

    const second = await signIn(api);
    const [agent] = api.parts.agents.list();
    expect((await api.app.inject({ method: "POST", url: `/v1/agents/${agent?.id ?? ""}/disconnect`, headers: owner })).json()).toMatchObject({ disconnectedAt: expect.any(String) });
    expect(await mayShop(api, second.tokens.access_token)).toBe(false);
    expect((await second.app.token({ grant_type: "refresh_token", refresh_token: second.tokens.refresh_token, client_id: second.clientId })).statusCode).toBe(400);
  });

  it("can sign in again as the agent it was before, on several computers", async () => {
    const api = await openApi();
    const first = await signIn(api);
    const [agent] = api.parts.agents.list();
    const again = await signIn(api, { agentId: agent?.id });
    expect(api.parts.agents.list()).toHaveLength(1);
    expect([await mayShop(api, first.tokens.access_token), await mayShop(api, again.tokens.access_token)]).toEqual([true, true]);
    // The owner can see that there were two, and where each of them went.
    expect(api.parts.agents.list()[0]?.signIns).toEqual([
      { returnsTo: "localhost:33418", local: true, at: expect.any(String) },
      { returnsTo: "localhost:33418", local: true, at: expect.any(String) },
    ]);
  });
});

describe("keys", () => {
  it("are shown once, work, and stop when the owner says so", async () => {
    const api = await openApi();
    const created = (await api.app.inject({ method: "POST", url: "/v1/agents", headers: owner, payload: { name: "Desktop" } })).json<{ key: string; agent: { id: string } }>();
    expect(await mayShop(api, created.key)).toBe(true);
    const listed = await api.app.inject({ url: "/v1/agents", headers: owner });
    expect(listed.body).toContain("Desktop");
    expect(listed.body).not.toContain(created.key);
    await api.app.inject({ method: "POST", url: `/v1/agents/${created.agent.id}/disconnect`, headers: owner });
    expect(await mayShop(api, created.key)).toBe(false);
  });
});

describe("the list of agents on disk", () => {
  async function temporaryPath(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "browsernet-agents-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    return join(directory, "new", "agents.json");
  }

  it("survives a restart, is private, and holds no secret", async () => {
    const path = await temporaryPath();
    const first = await openAgentRegistry({ file: createSecretFile(path) });
    const { key, agent } = await first.createKey("Desktop");
    const tokens = await first.signIn({ id: "app_1", appName: "App", redirectUris: [RETURN_TO] }, { name: "App" }, HERE);
    await first.close();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const saved = await readFile(path, "utf8");
    for (const secret of [key, tokens?.accessToken, tokens?.refreshToken]) expect(saved).not.toContain(secret);

    const second = await openAgentRegistry({ file: createSecretFile(path) });
    expect(second.identify(key)).toBe(agent.id);
    expect(second.identify(tokens?.accessToken ?? "")).toBe(tokens?.agentId);
    await second.close();
  });

  it("reports the end of an agent, whoever ended it, until that has been dealt with", async () => {
    const ended: string[] = [];
    const unexpected: string[] = [];
    let isDown = false;
    const agents = await openAgentRegistry({
      file: createSecretFile(await temporaryPath()),
      onDisconnect: async ({ name }, { isUnexpected }) => {
        if (isDown) throw new Error("no database");
        ended.push(name);
        if (isUnexpected) unexpected.push(name);
      },
    });
    const { agent } = await agents.createKey("Desktop");
    const app = { id: "app_1", appName: "App", redirectUris: [RETURN_TO] };
    const [one, two] = [await agents.signIn(app, { name: "App" }, HERE), await agents.signIn(app, { name: "Other app" }, HERE)];
    expect(ended).toEqual([]);
    // The app signs itself out.
    await agents.revoke(one?.refreshToken ?? "");
    expect(ended).toEqual(["App"]);
    // Somebody uses a copy of an old token.
    await agents.refresh("app_1", two?.refreshToken ?? "");
    await agents.refresh("app_1", `${"x".repeat(20)}.${(two?.refreshToken ?? "").split(".").at(-1)}`);
    expect(ended).toEqual(["App", "Other app"]);
    isDown = true;
    await expect(agents.disconnect(agent.id)).rejects.toThrow("no database");
    expect(agents.isDisconnected(agent.id)).toBe(true);
    isDown = false;
    await agents.disconnect(agent.id);
    await agents.disconnect(agent.id);
    expect(ended).toEqual(["App", "Other app", "Desktop"]);
    // The owner need not be told what they have done themselves.
    expect(unexpected).toEqual(["Other app"]);
    await agents.close();
  });

  it("is never replaced when it is damaged", async () => {
    const path = await temporaryPath();
    await (await openAgentRegistry({ file: createSecretFile(path) })).createKey("Desktop");
    for (const text of ["{", '{"agents":1}', ""]) {
      await writeFile(path, text);
      await expect(openAgentRegistry({ file: createSecretFile(path) })).rejects.toThrow(/damaged/);
      expect(await readFile(path, "utf8")).toBe(text);
    }
  });

  it("keeps a disconnected key from credentials.json disconnected", async () => {
    const file = createSecretMemory();
    const first = await openAgentRegistry({ file });
    await first.adoptKey("agent-local", "Local", "the-key");
    expect(first.identify("the-key")).toBe("agent-local");
    await first.disconnect("agent-local");
    for (const key of ["the-key", "a-new-key"]) {
      const next = await openAgentRegistry({ file });
      await next.adoptKey("agent-local", "Local", key);
      expect(next.identify(key)).toBeNull();
      expect(next.list()).toHaveLength(1);
    }
  });

  it("still knows the apps from the time when it kept a list of them", async () => {
    const file = createSecretMemory();
    const app = { id: "app_1", appName: "Old app", redirectUris: [RETURN_TO] };
    await file.save({ agents: [], clients: [{ ...app, registeredAt: "2026-01-01T00:00:00.000Z" }] });
    for (let restart = 0; restart < 2; restart += 1) {
      const agents = await openAgentRegistry({ file });
      const clients = createAppClients({ key: "key", earlier: (id) => agents.earlierClient(id) });
      expect(clients.find("app_1")).toEqual(app);
      expect(clients.find("app_2")).toBeNull();
      await agents.createKey("Something to save");
    }
  });
});

describe("apps that register", () => {
  const clients = createAppClients({ key: "key" });

  it("are known by their ID alone, however many there are", () => {
    const app = clients.register("Caf\u00e9 \ud83d\uded2", [RETURN_TO, "https://example.com/back?x=1"]);
    expect(createAppClients({ key: "key" }).find(app.id)).toEqual(app);
    expect(app.id).toMatch(/^[\x21-\x7e]+$/);
    expect(clients.register("Caf\u00e9 \ud83d\uded2", app.redirectUris).id).toBe(app.id);
  });

  it("cannot make up or change an ID", () => {
    const { id } = clients.register("App", [RETURN_TO]);
    const [content = "", signature = ""] = id.slice("app_".length).split(".");
    const forged = Buffer.from(JSON.stringify(["App", ["https://attacker.example/back"]])).toString("base64url");
    const others = [`app_${forged}.${signature}`, `app_${content}.${"A".repeat(43)}`, `app_${content}`, `${id}x`, "", createAppClients({ key: "another" }).register("App", [RETURN_TO]).id];
    for (const other of others) expect(clients.find(other)).toBeNull();
  });

  it("are refused when their addresses would not fit into a link", async () => {
    const app = appFor(await openApi());
    const long = Array.from({ length: 10 }, (_, index) => `https://example.com/${"x".repeat(500)}${index}`);
    expect(await app.register(long)).toMatchObject({ status: 400, body: { error: "invalid_redirect_uri" } });
    expect((await app.register(long.slice(0, 4))).status).toBe(201);
  });
});

describe("MCP over HTTP", () => {
  const MessageSchema = z.array(z.object({ type: z.string(), text: z.string() }));

  it("connects a real MCP client with nothing but the address", async () => {
    const api = await openApi();
    const url = new URL(`http://localhost:${await listen(api.app)}/mcp`);
    let clientInformation: OAuthClientInformationMixed | undefined;
    let tokens: OAuthTokens | undefined;
    let verifier = "";
    let page: URL | undefined;
    const provider: OAuthClientProvider = {
      redirectUrl: RETURN_TO,
      clientMetadata: { client_name: "Test client", redirect_uris: [RETURN_TO] },
      clientInformation: () => clientInformation,
      saveClientInformation: (information) => void (clientInformation = information),
      tokens: () => tokens,
      saveTokens: (next) => void (tokens = next),
      redirectToAuthorization: (address) => void (page = address),
      saveCodeVerifier: (next) => void (verifier = next),
      codeVerifier: () => verifier,
    };
    const first = new StreamableHTTPClientTransport(url, { authProvider: provider });
    await expect(new Client({ name: "test", version: "1.0.0" }).connect(first)).rejects.toBeInstanceOf(UnauthorizedError);

    const consent = await fetch(String(page), { redirect: "manual" });
    const id = requestIdIn(consent.headers.get("location"));
    const approved = await fetch(new URL(`/v1/connect-requests/${id}/approve`, url), { method: "POST", headers: { ...owner, "content-type": "application/json" }, body: JSON.stringify({ name: "Test client" }) });
    const { returnTo } = z.object({ returnTo: z.string() }).parse(await approved.json());
    await first.finishAuth(new URL(returnTo).searchParams.get("code") ?? "");

    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
    onTestFinished(() => client.close());
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(["search_products", "get_product", "request_purchase", "list_purchases", "get_purchase", "wait_for_purchase", "get_receipt", "cancel_purchase", "wait_for_text", "answer_text"]);
    const found = await client.callTool({ name: "search_products", arguments: { query: "socks" } });
    expect(found.isError ?? false).toBe(false);
    expect(MessageSchema.parse(found.content)[0]?.text).toContain("Wool socks");
    const purchase = await client.callTool({ name: "get_purchase", arguments: { purchase_id: "pur_1" } });
    expect(purchase.isError ?? false).toBe(false);
    expect(api.service.calls.at(-1)?.args[0]).toEqual({ kind: "agent", id: api.parts.agents.list()[0]?.id });
  });

  it("says when an app connects that it can tell about texts", async () => {
    const api = await openApi();
    const { key } = await api.parts.agents.createKey("ChatGPT");
    const port = await listen(api.app);
    for (const protocolVersion of ["2025-03-26", "2025-11-25"]) {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1" } } });
      const { body: answer } = await rawRequest(port, "/mcp", { host: `localhost:${port}`, "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` }, "POST", body);
      // The SDK's own client would leave out what it does not know.
      expect(JSON.parse(answer)).toMatchObject({ result: { protocolVersion, capabilities: { tools: {}, events: {} } } });
    }
  });

  it("is closed to the owner's token, to web pages, and to other methods", async () => {
    const api = await openApi();
    const port = await listen(api.app);
    const url = `http://localhost:${port}/mcp`;
    const post = (headers: Record<string, string>) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect((await post({})).status).toBe(401);
    expect((await post(owner)).status).toBe(403);
    expect((await post(bearer(AGENT_KEY))).status).toBe(200);
    for (const origin of ["https://evil.example", "null"]) expect((await post({ ...bearer(AGENT_KEY), origin })).status).toBe(403);
    expect((await post({ ...bearer(AGENT_KEY), origin: "http://localhost:6274" })).status).toBe(200);
    for (const method of ["GET", "DELETE"]) {
      expect((await fetch(url, { method })).status).toBe(401);
      const response = await fetch(url, { method, headers: bearer(AGENT_KEY) });
      expect([response.status, response.headers.get("allow")]).toEqual([405, "POST"]);
    }
    expect((await fetch(url, { method: "POST", headers: bearer(AGENT_KEY) })).status).toBe(400);
    expect((await rawRequest(port, "/.well-known/oauth-authorization-server", { host: "evil.example" })).status).toBe(421);
  });
});
