import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, connect, createServer, type Server, Socket } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { listenOnLocalhost } from "../src/loopback.ts";
import { openApi, rawRequest } from "./helpers.ts";

const portOf = (server: Server): number => (server.address() as AddressInfo).port;

async function listenAt(host: string, port = 0, server = createServer()): Promise<Server> {
  server.listen({ host, port, exclusive: true });
  await once(server, "listening");
  onTestFinished(() => void server.close());
  return server;
}

/** Whether another program could still listen there. */
async function isFree(host: string, port: number): Promise<boolean> {
  const server = createServer();
  const free = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen({ host, port, exclusive: true }, () => resolve(true));
  });
  if (free) await new Promise((resolve) => server.close(resolve));
  return free;
}

async function answering(text: string) {
  const server = createHttpServer((_request, response) => void response.end(text));
  onTestFinished(() => void server.close());
  let port = 0;
  const held = await listenOnLocalhost(0, async (wanted) => {
    port = portOf(await listenAt("127.0.0.1", wanted, server));
  });
  onTestFinished(held.close);
  return { port, server, held };
}

describe("a server on localhost", () => {
  it("answers at both addresses and leaves neither to another program", async () => {
    const { port, held } = await answering("BrowserNet");
    for (const host of ["127.0.0.1", "[::1]", "localhost"]) expect(await (await fetch(`http://${host}:${port}`)).text(), host).toBe("BrowserNet");
    expect(await isFree("::1", port)).toBe(false);
    expect(await isFree("127.0.0.1", port)).toBe(false);
    await held.close();
    expect(await isFree("::1", port)).toBe(true);
  });

  it.each(["::1", "127.0.0.1"])("does not start when another program is at %s already", async (host) => {
    const port = portOf(await listenAt(host));
    const start = listenOnLocalhost(port, async (wanted) => void (await listenAt("127.0.0.1", wanted)));
    await expect(start).rejects.toThrow(`Another program already uses port ${port}. Maybe BrowserNet is running already.`);
    if (host === "127.0.0.1") expect(await isFree("::1", port)).toBe(true);
  });

  it("lets nothing through before its own server answers, not even to a program that took its place", async () => {
    let arrived = 0;
    const thief = await listenAt("127.0.0.1", 0, createServer(() => void (arrived += 1)));
    const port = portOf(thief);
    let early = new Socket();
    const start = listenOnLocalhost(port, async () => {
      early = connect({ host: "::1", port }).on("error", () => undefined);
      await once(early, "connect");
      early.write("a password");
      throw new Error("The server could not start");
    });
    await expect(start).rejects.toThrow("The server could not start");
    await new Promise<void>((resolve) => (early.closed ? resolve() : early.once("close", () => resolve())));
    expect(arrived).toBe(0);
  });

  it("passes on what came while its own server was starting", async () => {
    const server = createHttpServer((_request, response) => void response.end("late"));
    let answer: Promise<string> | null = null;
    const held = await listenOnLocalhost(0, async (port) => {
      answer = fetch(`http://[::1]:${port}`).then((response) => response.text());
      await listenAt("127.0.0.1", port, server);
    });
    onTestFinished(held.close);
    expect(await answer).toBe("late");
  });

  it("finds another port when it may take any and its first is in use at the other address", async () => {
    const tried: number[] = [];
    const held = await listenOnLocalhost(0, async (port) => {
      tried.push(port);
      if (tried.length === 1) await listenAt("127.0.0.1", port);
      await listenAt("127.0.0.1", port);
    });
    onTestFinished(held.close);
    expect(tried).toHaveLength(2);
  });

  it("tells each side when the other is gone", async () => {
    let gone: Promise<unknown> | null = null;
    const server = createHttpServer((request) => void (gone = once(request.socket, "close")));
    const held = await listenOnLocalhost(0, async (port) => void (await listenAt("127.0.0.1", port, server)));
    onTestFinished(held.close);
    const impatient = fetch(`http://[::1]:${portOf(server)}`, { signal: AbortSignal.timeout(100) });
    await expect(impatient).rejects.toThrow();
    await gone;

    const cutOff = fetch(`http://[::1]:${portOf(server)}`);
    server.once("request", () => server.closeAllConnections());
    await expect(cutOff).rejects.toThrow();
  });

  it("carries a large answer whole, also to a client that has finished sending", async () => {
    const large = "x".repeat(3_000_000);
    const server = createServer({ allowHalfOpen: true }, (socket) => void socket.on("end", () => socket.end(large)).resume());
    const held = await listenOnLocalhost(0, async (port) => void (await listenAt("127.0.0.1", port, server)));
    onTestFinished(held.close);
    const client = connect({ host: "::1", port: portOf(server), allowHalfOpen: true });
    client.end("done");
    let length = 0;
    for await (const chunk of client) length += chunk.length;
    expect(length).toBe(large.length);
  });
});

describe("the API on localhost", () => {
  it("can take another port when it may take any", async () => {
    const { app } = await openApi();
    let tries = 0;
    let port = 0;
    const held = await listenOnLocalhost(0, async (wanted) => {
      tries += 1;
      if (tries === 1) await listenAt("127.0.0.1", wanted);
      await app.listen({ host: "127.0.0.1", port: wanted });
      port = wanted;
    });
    onTestFinished(held.close);
    expect(tries).toBe(2);
    expect((await rawRequest(port, "/healthz", { host: `localhost:${port}` })).status).toBe(200);
    expect((await fetch(`http://localhost:${port}/healthz`)).status).toBe(200);
  });
});
