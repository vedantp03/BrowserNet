import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { TOO_MUCH_AT_ONCE } from "@browsernet/contracts/entrance";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type GateOptions, LIMITS, openGate, visitorOf } from "../src/gate.ts";
import { createLimits } from "../src/limits.ts";
import { rawRequest } from "./helpers.ts";

const HOST = "browsernet.example";
const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 10 });

interface Got {
  method: string;
  url: string;
  rawHeaders: string[];
  body: string;
}

/** Stands in for the API or the console, and tells what arrived. */
async function inside(name: string) {
  const got: Got[] = [];
  const gone: string[] = [];
  const state = { isSilent: false, status: 200, lets: (_authorization: string | undefined): boolean => true };
  const server = createServer((request: IncomingMessage, response) => {
    if (request.url === "/healthz" || request.url === "/icon.svg") return void response.writeHead(state.status).end("ok");
    response.once("close", () => response.writableFinished || gone.push(request.url ?? ""));
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      got.push({ method: request.method ?? "", url: request.url ?? "", rawHeaders: request.rawHeaders, body: Buffer.concat(chunks).toString("utf8") });
      if (!state.isSilent) response.writeHead(state.lets(request.headers.authorization) ? state.status : 401, ["Set-Cookie", "a=1", "Set-Cookie", "b=2", "X-From", name, "Connection", "close"]).end(`${name} answers`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = async (): Promise<void> => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => void server.close(() => resolve()));
  };
  onTestFinished(close);
  return { got, gone, state, close, port: (server.address() as AddressInfo).port };
}

async function open(options: Partial<GateOptions> = {}) {
  const [api, console] = await Promise.all([inside("api"), inside("console")]);
  const gate = await openGate({ publicUrl: `https://${HOST}`, port: 0, host: "127.0.0.1", apiPort: api.port, consolePort: console.port, visitorHeader: "fly-client-ip", ...options });
  onTestFinished(() => gate.close());
  const ask = (path: string, { headers = {}, method, body }: { method?: string; body?: string; headers?: Record<string, string> } = {}) =>
    rawRequest(gate.port, path, { host: HOST, "fly-client-ip": "203.0.113.7", ...headers }, method, body);
  return { api, console, gate, ask };
}

const valuesOf = ({ rawHeaders }: Got, wanted: string): string[] => rawHeaders.filter((_, i) => i % 2 === 1 && rawHeaders[i - 1]?.toLowerCase() === wanted);

describe("the way in from the internet", () => {
  it("leads agents to the API and everybody else to the console", async () => {
    const { api, console, ask } = await open();
    for (const path of ["/mcp", "/mcp?x=1", "/agent.mjs", "/oauth/authorize?client_id=1", "/.well-known/oauth-protected-resource/mcp", "/.well-known/openid-configuration"]) expect((await ask(path)).body, path).toBe("api answers");
    // The rest of the API is not reachable. The console has nothing under these names.
    for (const path of ["/", "/sign-in?next=%2Ftexts", "/v1/purchases", "/v1/invitations", "/mcpx", "/oauth", "//mcp", "/%6dcp"]) expect((await ask(path)).body, path).toBe("console answers");
    expect(api.got.map(({ url }) => url)).toEqual(["/mcp", "/mcp?x=1", "/agent.mjs", "/oauth/authorize?client_id=1", "/.well-known/oauth-protected-resource/mcp", "/.well-known/openid-configuration"]);
    expect(console.got[1]?.url).toBe("/sign-in?next=%2Ftexts");
  });

  it("says who is in the way when its port is taken", async () => {
    const { api, gate } = await open();
    await expect(openGate({ publicUrl: `https://${HOST}`, port: gate.port, host: "127.0.0.1", apiPort: api.port, consolePort: api.port, visitorHeader: null })).rejects.toThrow(`Another program already uses port ${gate.port}`);
  });

  it("knows each address by one spelling only, so that nobody gets around a limit", async () => {
    const { api, console, ask } = await open();
    for (const path of ["/mcp/../v1/app", "/_next/static/../../account", "/_next/static/%2e%2e/%2E./account", "/./sign-in", "/oauth/%61uthorize", "/oauth/%72egister", "/.well-known/%6f", "/sign-in\\code"]) expect((await ask(path)).status, path).toBe(400);
    expect([api.got, console.got]).toEqual([[], []]);
    // Pages can have such an address. Anything odd among the unchanging files counts as a page.
    expect((await ask("/purchases/a%20b")).status).toBe(200);
  });

  it("passes on what was sent, but not what a visitor claims about its way here", async () => {
    const { console, ask } = await open();
    const response = await ask("/texts", { method: "POST", body: "text=YES", headers: { "content-type": "application/x-www-form-urlencoded", cookie: "a=1; b=2", origin: `https://${HOST}`, "next-action": "abc", "x-forwarded-host": "evil.test", "x-forwarded-for": "127.0.0.1", "x-forwarded-proto": "http", forwarded: "host=evil.test", "x-real-ip": "127.0.0.1", "x-middleware-subrequest": "proxy", "fly-region": "xyz" } });
    const [got] = console.got;
    if (got === undefined) throw new Error("Nothing arrived");
    expect(got).toMatchObject({ method: "POST", url: "/texts", body: "text=YES" });
    expect([valuesOf(got, "host"), valuesOf(got, "cookie"), valuesOf(got, "origin"), valuesOf(got, "next-action"), valuesOf(got, "content-length")]).toEqual([[HOST], ["a=1; b=2"], [`https://${HOST}`], ["abc"], ["8"]]);
    expect(valuesOf(got, "x-forwarded-proto")).toEqual(["https"]);
    for (const name of ["x-forwarded-host", "x-forwarded-for", "forwarded", "x-real-ip", "x-middleware-subrequest", "fly-region", "fly-client-ip"]) expect(valuesOf(got, name), name).toEqual([]);
    expect(response.headers["set-cookie"]).toEqual(["a=1", "b=2"]);
    expect(response.headers["strict-transport-security"]).toBe("max-age=31536000");
  });

  it("only answers to its public name", async () => {
    const { api, console, ask, gate } = await open();
    for (const host of ["evil.test", `${HOST}.evil.test`, `www.${HOST}`, `${HOST}:8080`, "localhost", "127.0.0.1", ""]) expect((await ask("/", { headers: { host } })).status, host).toBe(421);
    expect((await rawRequest(gate.port, "/", ["Host", HOST, "Host", "evil.test"])).status).toBeGreaterThanOrEqual(400);
    expect((await ask("/", { headers: { host: `${HOST}:443` } })).status).toBe(200);
    expect((await ask("/", { headers: { host: HOST.toUpperCase() } })).status).toBe(200);
    expect(api.got.length + console.got.length).toBe(2);
  });

  it("refuses an address with a host in it", async () => {
    const { console, gate } = await open();
    const socket = connect(gate.port, "127.0.0.1");
    onTestFinished(() => void socket.destroy());
    let answer = "";
    socket.on("data", (chunk: Buffer) => (answer += chunk.toString("utf8")));
    socket.write(`GET http://evil.test/ HTTP/1.1\r\nHost: ${HOST}\r\nConnection: close\r\n\r\n`);
    await once(socket, "close");
    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    expect(console.got).toEqual([]);
  });

  it("takes no more than a form or a message needs, whether or not its length was announced", async () => {
    const { api, ask } = await open();
    const post = (length: number, headers: Record<string, string>) => ask("/mcp", { method: "POST", body: "x".repeat(length), headers });
    const most = 128 * 1024;
    for (const [length, status] of [[most, 200], [most + 1, 413]] as const) {
      expect((await post(length, { "content-length": String(length) })).status).toBe(status);
      expect((await post(length, { "transfer-encoding": "chunked" })).status).toBe(status);
    }
    expect(api.got.map(({ body }) => body.length)).toEqual([most, most]);
  });

  it("says when the inside does not answer, and lets go of it when a visitor leaves", async () => {
    const { api, console, ask, gate } = await open();
    console.state.isSilent = true;
    const socket = connect(gate.port, "127.0.0.1");
    socket.write(`GET /live HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`);
    await until(() => expect(console.got).toHaveLength(1));
    socket.destroy();
    await until(() => expect(console.gone).toEqual(["/live"]));
    await api.close();
    const response = await ask("/mcp", { method: "POST", body: "{}" });
    expect([response.status, JSON.parse(response.body)]).toEqual([502, { error: { code: "UNAVAILABLE", message: expect.any(String) } }]);
  });

  it("tells whoever watches over it whether both sides are up, under any name", async () => {
    const { console, ask } = await open();
    expect(await ask("/healthz", { headers: { host: "10.0.0.1:8080" } })).toMatchObject({ status: 200, body: '{"ok":true}' });
    await console.close();
    expect((await ask("/healthz", { headers: { host: "10.0.0.1:8080" } })).status).toBe(503);
  });

  it("closes while visitors hold connections open", async () => {
    const { console, gate } = await open();
    console.state.isSilent = true;
    const [idle, waiting] = [connect(gate.port, "127.0.0.1"), connect(gate.port, "127.0.0.1")];
    for (const socket of [idle, waiting]) socket.on("error", () => undefined);
    waiting.write(`GET /live HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`);
    await until(() => expect(console.got).toHaveLength(1));
    const asked = performance.now();
    await gate.close();
    expect(performance.now() - asked).toBeLessThan(3_000);
  });
});

describe("how much one visitor can do", () => {
  it("is limited for each visitor alone, and comes back", async () => {
    let now = 0;
    const { api, console, ask } = await open({ clock: () => now });
    const post = (address: string, path = "/sign-in") => ask(path, { method: "POST", body: "phone=1", headers: { "fly-client-ip": address } });
    for (let i = 0; i < LIMITS.signIn.atOnce; i += 1) expect((await post("203.0.113.7", i % 2 === 0 ? "/sign-in" : "/sign-in/code")).status).toBe(200);
    const refused = await post("203.0.113.7");
    expect([refused.status, refused.headers["retry-after"]]).toEqual([429, "6"]);
    // Next shows a form these words when the type is exactly this.
    expect([refused.body, refused.headers["content-type"]]).toEqual([`${TOO_MUCH_AT_ONCE}\n`, "text/plain"]);
    // Reading pages, agents and other people carry on.
    expect((await ask("/sign-in")).status).toBe(200);
    expect((await ask("/mcp", { method: "POST", body: "{}" })).status).toBe(200);
    expect((await post("203.0.113.8")).status).toBe(200);
    now += 6_000;
    expect((await post("203.0.113.7")).status).toBe(200);
    expect((await post("203.0.113.7")).status).toBe(429);
    expect(console.got.filter(({ method }) => method === "POST")).toHaveLength(LIMITS.signIn.atOnce + 2);
    expect(api.got).toHaveLength(1);
  });

  it("tells whoever watches over it what does not work, and does not ask each time", async () => {
    let now = 0;
    const works = { database: true, texts: true };
    const asked = vi.fn();
    const { console, ask } = await open({ clock: () => now, parts: { database: () => (works.database ? true : Promise.reject(new Error("do-not-print"))), texts: async () => (asked(), works.texts) } });
    expect(await ask("/status")).toMatchObject({ status: 200, body: '{"ok":true}' });
    Object.assign(works, { database: false, texts: false });
    console.state.status = 500;
    expect((await ask("/status")).status).toBe(200);
    expect(asked).toHaveBeenCalledTimes(1);
    now += 10_000;
    expect(await ask("/status")).toMatchObject({ status: 503, body: '{"ok":false,"trouble":["pages","database","texts"]}' });
    expect(await ask("/status", { method: "HEAD" })).toMatchObject({ status: 503, body: "" });
    expect(asked).toHaveBeenCalledTimes(2);
    // The network in front would start the server anew, which does not bring back a database.
    console.state.status = 200;
    expect((await ask("/healthz")).status).toBe(200);
  });

  it("ends for the day when all of them together have used up what it may send", async () => {
    let now = Date.UTC(2026, 11, 24, 23, 59);
    const said: string[] = [];
    const { api, console, ask } = await open({ clock: () => now, maxDailyBytes: 20_000, say: (message) => void said.push(message) });
    const from = (visitor: number, path = "/") => ask(path, { headers: { "fly-client-ip": `203.0.113.${visitor}` } });
    // Each of them costs a little more than 1,000 bytes.
    for (let visitor = 101; visitor <= 119; visitor += 1) expect((await from(visitor)).status).toBe(200);
    const refused = await from(5);
    expect([refused.status, refused.headers["retry-after"]]).toEqual([503, "60"]);
    expect((await from(6, "/mcp")).status).toBe(503);
    expect(said).toEqual([expect.stringContaining("closed until midnight UTC")]);
    // Whoever watches over the server must not take it for broken and start it anew.
    expect((await from(7, "/healthz")).status).toBe(200);
    expect([console.got.length, api.got.length]).toEqual([19, 0]);
    now += 60_000;
    expect((await from(5)).status).toBe(200);
  });

  it("gives nobody more than a tenth of that, and takes nothing from the others", async () => {
    let now = Date.UTC(2026, 11, 24, 23, 59);
    const { ask } = await open({ clock: () => now, maxDailyBytes: 50_000, say: () => undefined });
    const from = async (visitor: string, path = "/", key?: string) => (await ask(path, { headers: { "fly-client-ip": visitor, ...(key !== undefined && { authorization: `Bearer ${key}` }) } })).status;
    for (let i = 0; i < 4; i += 1) expect(await from("203.0.113.1")).toBe(200);
    expect(await from("203.0.113.1")).toBe(429);
    expect(await from("203.0.113.2")).toBe(200);
    // An agent whose key was good has a share of its own, wherever it speaks from.
    expect(await from("203.0.113.3", "/mcp", "bn_access_ann0_one")).toBe(200);
    for (let i = 0; i < 4; i += 1) expect(await from("203.0.113.1", "/mcp", "bn_access_ann0_one")).toBe(200);
    expect(await from("203.0.113.4", "/mcp", "bn_access_ann0_one")).toBe(429);
    now += 60_000;
    expect(await from("203.0.113.1")).toBe(200);
  });

  it("ends a connection on which nothing moves any more", async () => {
    const { gate, console } = await open({ idleMs: 200 });
    console.state.isSilent = true;
    const socket = connect(gate.port, "127.0.0.1");
    onTestFinished(() => void socket.destroy());
    socket.write(`GET / HTTP/1.1\r\nHost: ${HOST}\r\nFly-Client-IP: 203.0.113.7\r\n\r\n`);
    await once(socket.resume(), "close");
    await until(() => expect(console.gone).toEqual(["/"]));
  });

  it("holds for forms that are sent to other pages too, but not for agents", async () => {
    const { ask } = await open({ clock: () => 0 });
    const post = async (path: string) => (await ask(path, { method: "POST", body: "x" })).status;
    for (let i = 0; i < LIMITS.forms.atOnce; i += 1) expect(await post(i % 2 === 0 ? "/account" : "/")).toBe(200);
    expect(await post("/texts")).toBe(429);
    expect(await post("/mcp")).toBe(200);
    expect(await post("/sign-in")).toBe(200);
  });

  it("is low for the program that people download, because that is big", async () => {
    const { ask } = await open({ clock: () => 0 });
    for (let i = 0; i < LIMITS.program.atOnce; i += 1) expect((await ask("/agent.mjs")).status).toBe(200);
    expect((await ask("/agent.mjs")).status).toBe(429);
    expect((await ask("/mcp", { method: "POST", body: "{}" })).status).toBe(200);
  });

  it("counts all agents of one person together", async () => {
    const { ask } = await open({ clock: () => 0 });
    const from = async (key: string) => (await ask("/mcp", { method: "POST", body: "{}", headers: { authorization: key } })).status;
    const keys = ["Bearer bn_access_ann0_one", "bearer bn_access_ann0_two", "BEARER bn_agent_ann0_three"];
    for (const key of [...keys, "Bearer bn_access_ben0_one"]) expect(await from(key)).toBe(200);
    for (let i = 0; i < LIMITS.agent.atOnce; i += 1) expect(await from(keys[i % 3] ?? "")).toBe(200);
    for (const key of keys) expect(await from(key)).toBe(429);
    expect(await from("Bearer bn_access_ben0_one")).toBe(200);
  });

  it("tells the agents of one app's servers apart once their keys were good", async () => {
    const { api, ask } = await open({ clock: () => 0 });
    api.state.lets = (authorization = "") => ["Bearer ann", "Bearer ben"].includes(authorization);
    const from = async (key?: string) => (await ask("/mcp", { method: "POST", body: "{}", headers: { "fly-client-ip": "160.79.104.10", ...(key !== undefined && { authorization: `Bearer ${key}` }) } })).status;
    expect([await from("ann"), await from("ben")]).toEqual([200, 200]);
    let last = 0;
    for (let i = 0; i < LIMITS.all.atOnce; i += 1) last = await from(i % 2 === 0 ? undefined : `guess-${i}`);
    expect(last).toBe(429);
    for (let i = 0; i < LIMITS.agent.atOnce; i += 1) expect(await from("ann")).toBe(200);
    expect(await from("ann")).toBe(429);
    expect(await from("ben")).toBe(200);
    // Its owner disconnects it. From then on it is one of many again.
    api.state.lets = () => false;
    expect([await from("ben"), await from("ben")]).toEqual([401, 429]);
  });

  it("does not hang on a header that anybody can set when nothing is in front", async () => {
    const { ask } = await open({ visitorHeader: null, clock: () => 0 });
    let last = 0;
    for (let i = 0; i <= LIMITS.signIn.atOnce; i += 1) ({ status: last } = await ask("/sign-in", { method: "POST", body: "x", headers: { "fly-client-ip": `203.0.113.${i}` } }));
    expect(last).toBe(429);
  });

  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["::ffff:203.0.113.7", "203.0.113.7"],
    ["2001:db8:1:22ff::1", "2001:db8:1:22"],
    ["2001:0DB8:0001:2200:ffff:ffff:ffff:ffff", "2001:db8:1:22"],
    ["2001:db8:1:2301::1", "2001:db8:1:23"],
    ["fe80::1%en0", "fe80:0:0:0"],
    ["::1", "0:0:0:0"],
    ["2001:db8::", "2001:db8:0:0"],
    ["203.0.113.7, 10.0.0.1", "unknown"],
    ["", "unknown"],
  ])("counts %s as %s", (address, visitor) => expect(visitorOf(address)).toBe(visitor));

  it("forgets who was here longest ago before it runs out of room", () => {
    let now = 0;
    const limits = createLimits({ all: { atOnce: 1, perMinute: 1 } }, () => now, 2);
    expect([limits.take("all", "a"), limits.take("all", "b"), limits.take("all", "a")]).toEqual([null, null, 60]);
    expect([limits.take("all", "c"), limits.take("all", "a"), limits.take("all", "b")]).toEqual([null, 60, null]);
    now += 30_000;
    expect(limits.take("all", "b")).toBe(30);
    // A clock that is set back gives nothing away.
    now -= 90_000;
    expect(limits.take("all", "b")).toBe(30);
  });
});
