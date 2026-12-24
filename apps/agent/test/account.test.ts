import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { openAccount } from "../src/account.ts";
import { createBrowserNet } from "../src/network.ts";
import { SignedOut } from "../src/sign-in.ts";
import { createSecretFile } from "@browsernet/contracts/secret-file";

const NEVER = new AbortController().signal;
const HOUR_MS = 3_600_000;

async function serve(answer: RequestListener): Promise<string> {
  const server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise((resolve) => (server.close(() => resolve()), server.closeAllConnections())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const readBody = async (request: Parameters<RequestListener>[0]): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

describe("the sign-in that is kept", () => {
  async function open(url: string, expiresAt: number, onUnsaved?: () => void) {
    const home = await mkdtemp(join(tmpdir(), "bn-account-"));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const path = join(home, "host", "account.json");
    await createSecretFile(path).save({ program: "codex", tokens: { clientId: "app_1", accessToken: "old", refreshToken: "r1", expiresAt } });
    return { path, account: await openAccount(path, url, NEVER, onUnsaved) };
  }

  it("is renewed once for everybody who needs it, and kept before it is used", async () => {
    const asked: string[] = [];
    const url = await serve(async (request, response) => {
      asked.push(new URLSearchParams(await readBody(request)).get("refresh_token") ?? "");
      response.end(JSON.stringify({ access_token: "new", refresh_token: "r2", expires_in: 3600 }));
    });
    const { path, account } = await open(url, Date.now() + 60_000);
    expect(await Promise.all([account.key(false), account.key(false), account.key(true)])).toEqual(["new", "new", "new"]);
    expect(asked).toEqual(["r1"]);
    expect(await createSecretFile(path).load()).toMatchObject({ program: "codex", tokens: { accessToken: "new", refreshToken: "r2" } });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await account.key(false)).toBe("new");
    expect(asked).toHaveLength(1);
  });

  it("is used all the same when it cannot be kept, such as on a full disk", async () => {
    let count = 0;
    const url = await serve((_request, response) => void response.end(JSON.stringify({ access_token: `new${(count += 1)}`, refresh_token: "r2", expires_in: 3600 })));
    let unsaved = 0;
    const { path, account } = await open(url, Date.now(), () => void (unsaved += 1));
    await chmod(join(path, ".."), 0o500);
    expect([await account.key(false), await account.key(false)]).toEqual(["new1", "new1"]);
    await chmod(join(path, ".."), 0o700);
    expect([count, unsaved]).toEqual([1, 1]);
  });

  it("is over when BrowserNet says so, and only then", async () => {
    let status = 200;
    const url = await serve(async (_request, response) => void response.writeHead(status).end(JSON.stringify({ error: "invalid_grant" })));
    const { path, account } = await open(url, Date.now() + HOUR_MS);
    expect(await account.key(false)).toBe("old");
    status = 400;
    await expect(account.key(true)).rejects.toThrow(SignedOut);
    expect(await createSecretFile(path).load()).toEqual({ program: "codex", tokens: null });
  });
});

describe("a connection that comes and goes", () => {
  it("is waited out, and said once", async () => {
    const answers: RequestListener[] = [
      (request) => request.socket.destroy(),
      (_request, response) => void response.writeHead(502).end("<html>Bad gateway</html>"),
      (_request, response) => void response.end("half an ans"),
      (_request, response) => void response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "BrowserNet is starting" }] } })),
    ];
    const keys: (string | undefined)[] = [];
    const url = await serve((request, response) => {
      keys.push(request.headers.authorization);
      const next = answers.shift();
      if (next !== undefined) return next(request, response);
      response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: { is_chosen: true, text: null, is_over: false } } }));
    });
    const said: string[] = [];
    const net = createBrowserNet({ mcpUrl: `${url}/mcp`, key: async () => "k", onTrouble: () => void said.push("gone"), onReturn: () => void said.push("back"), firstPauseMs: 1 });
    const wait = { isFirst: false, workingOn: null };
    expect(await net.next(wait, NEVER)).toEqual({ isChosen: true, text: null, isOver: false });
    expect(await net.next(wait, NEVER)).toEqual({ isChosen: true, text: null, isOver: false });
    expect(said).toEqual(["gone", "back"]);
    expect(keys).toHaveLength(6);
  });

  it("asks for a new key when BrowserNet refuses the last one, and gives up when that is no good either", async () => {
    let good = "new";
    const url = await serve((request, response) => {
      if (request.headers.authorization !== `Bearer ${good}`) return void response.writeHead(401).end("{}");
      response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: { is_delivered: true } } }));
    });
    const net = createBrowserNet({ mcpUrl: `${url}/mcp`, key: async (isRefused) => (isRefused ? "new" : "old"), onTrouble: () => undefined, onReturn: () => undefined, firstPauseMs: 1 });
    expect(await net.answer("text_1", "Here.", false, NEVER)).toBe(true);
    good = "other";
    await expect(net.answer("text_1", "Here.", false, NEVER)).rejects.toThrow("does not accept this sign-in");
  });
});
