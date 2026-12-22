import { once } from "node:events";
import { connect } from "node:net";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AGENT_KEY, bearer, listen, openApi, OWNER_TOKEN, rawRequest } from "./helpers.ts";

const agent = bearer(AGENT_KEY);
const LONG_POLL = "/v1/purchases/pur_1?wait_ms=25000&while=awaiting_approval";

describe("the Host header", () => {
  it("accepts localhost and 127.0.0.1 with the port it listens on", async () => {
    const { app } = await openApi();
    const port = await listen(app);
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `LOCALHOST:${port}`]) {
      expect((await rawRequest(port, "/healthz", { host })).status, host).toBe(200);
      expect((await rawRequest(port, "/v1/purchases", { host, ...agent })).status, host).toBe(200);
    }
  });

  it("rejects every other name and port, with a valid credential too", async () => {
    const { app, service } = await openApi();
    const port = await listen(app);
    const hosts = [
      "evil.test",
      `evil.test:${port}`,
      `localhost.evil.test:${port}`,
      `127.0.0.1.evil.test:${port}`,
      `evil.test#localhost:${port}`,
      `user@localhost:${port}`,
      `localhost.:${port}`,
      `0.0.0.0:${port}`,
      `127.0.0.2:${port}`,
      `2130706433:${port}`,
      `[::1]:${port}`,
      `localhost:${port + 1}`,
      `localhost:0${port}0`,
      "localhost",
      "localhost:",
      "",
    ];
    for (const host of hosts) {
      for (const path of ["/healthz", "/v1/purchases", "/nowhere"]) {
        const response = await rawRequest(port, path, { host, ...bearer(OWNER_TOKEN) });
        expect(response.status, `${host} ${path}`).toBe(421);
        expect(JSON.parse(response.body)).toMatchObject({ error: { code: "MISDIRECTED_REQUEST" } });
      }
    }
    expect(service.calls).toEqual([]);
  });

  it("is not fooled by forwarding headers or repeated headers", async () => {
    const { app, service } = await openApi();
    const port = await listen(app);
    const good = `localhost:${port}`;
    const forwarded = { "x-forwarded-host": good, forwarded: `host=${good}`, "x-forwarded-for": "127.0.0.1", ...agent };
    expect((await rawRequest(port, "/v1/purchases", { host: "evil.test", ...forwarded })).status).toBe(421);

    const authorization = ["Authorization", `Bearer ${AGENT_KEY}`];
    expect((await rawRequest(port, "/v1/purchases", ["Host", good, "Host", "evil.test", ...authorization])).status).not.toBe(200);
    const twice = await rawRequest(port, "/v1/metrics", ["Host", good, ...authorization, "Authorization", `Bearer ${OWNER_TOKEN}`]);
    expect(twice.status).toBe(401);
    expect(service.calls).toEqual([]);
  });

  it("sends no CORS headers and does not answer a preflight", async () => {
    const { app } = await openApi();
    const port = await listen(app);
    const origin = { host: `localhost:${port}`, origin: "http://evil.test", "access-control-request-method": "GET", "access-control-request-headers": "authorization" };
    for (const response of [
      await rawRequest(port, "/v1/purchases", origin, "OPTIONS"),
      await rawRequest(port, "/v1/purchases", { ...origin, ...agent }),
      await rawRequest(port, "/healthz", origin),
    ]) {
      expect(Object.keys(response.headers).filter((name) => name.startsWith("access-control-"))).toEqual([]);
    }
    expect((await rawRequest(port, "/v1/purchases", origin, "OPTIONS")).status).toBe(401);
  });
});

describe("the long poll", () => {
  const waits = (calls: { method: string; args: unknown[] }[]) => calls.filter((call) => call.method === "waitForChange");

  it("answers as soon as the purchase leaves the listed states", async () => {
    const { app, service } = await openApi();
    const pending = app.inject({ url: "/v1/purchases/pur_1?wait_ms=20000&while=awaiting_approval,approved", headers: agent });
    await vi.waitFor(() => expect(waits(service.calls)).toHaveLength(1));
    service.setState("failed");
    expect((await pending).json()).toMatchObject({ id: "pur_1", state: "failed" });
    expect(service.calls).toEqual([{ method: "waitForChange", args: [{ kind: "agent", id: "agent-a" }, "pur_1", ["awaiting_approval", "approved"], 20_000] }]);
  });

  it("waits for any change when no states are listed", async () => {
    const { app, service } = await openApi();
    const pending = app.inject({ url: "/v1/purchases/pur_1?wait_ms=25000", headers: agent });
    await vi.waitFor(() => expect(waits(service.calls)).toHaveLength(1));
    expect(waits(service.calls)[0]?.args[2]).toEqual(["awaiting_approval"]);
    service.setState("approved");
    expect((await pending).json()).toMatchObject({ state: "approved" });
  });

  it("answers at once when the purchase is already in another state, or when there is no wait", async () => {
    const { app, service } = await openApi();
    for (const query of ["?wait_ms=25000&while=draft,quoted", "?wait_ms=0&while=awaiting_approval", "?while=awaiting_approval", ""]) {
      expect((await app.inject({ url: `/v1/purchases/pur_1${query}`, headers: agent })).json()).toMatchObject({ state: "awaiting_approval" });
    }
    expect(waits(service.calls)).toHaveLength(1);
  });

  it("answers with the unchanged purchase when the time is up", async () => {
    const { app } = await openApi();
    const response = await app.inject({ url: "/v1/purchases/pur_1?wait_ms=40&while=awaiting_approval", headers: agent });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ state: "awaiting_approval" });
  });

  it("waits at most 25 seconds, whatever was asked for", async () => {
    const { app, service } = await openApi();
    await app.inject({ url: "/v1/purchases/pur_1?wait_ms=600000&while=draft", headers: agent });
    expect(waits(service.calls)[0]?.args[3]).toBe(25_000);
  });

  it("maps an error that happens during the wait", async () => {
    const { app, service, log } = await openApi();
    service.waitForChange = () => Promise.reject(new Error("lost the database"));
    expect((await app.inject({ url: LONG_POLL, headers: agent })).statusCode).toBe(500);
    expect(log).toHaveLength(1);
  });

  it("ends when the client disconnects", async () => {
    const { app, service, log } = await openApi();
    let failLate: (() => void) | undefined;
    service.waitForChange = () => new Promise((_resolve, reject) => (failLate = () => reject(new Error("too late"))));
    const port = await listen(app);
    const client = new AbortController();
    const pending = fetch(`http://127.0.0.1:${port}${LONG_POLL}`, { headers: agent, signal: client.signal });
    await vi.waitFor(() => expect(failLate).toBeDefined());

    client.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(async () => {
      const open = await new Promise<number>((resolve, reject) => app.server.getConnections((error, count) => (error ? reject(error) : resolve(count))));
      expect(open).toBe(0);
    });
    // A handler that was still waiting would report this as an unexpected error.
    failLate?.();
    await new Promise((resolve) => setImmediate(resolve));
    expect(log).toEqual([]);
  });

  it("ends promptly when the server closes, and close() does not wait for idle connections", async () => {
    const { app, service } = await openApi();
    const port = await listen(app);
    // fetch keeps its connections alive, which is what would hold a server open.
    const url = `http://127.0.0.1:${port}`;
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
    const polls = [1, 2, 3].map(() => fetch(`${url}${LONG_POLL}`, { headers: agent }));
    await vi.waitFor(() => expect(waits(service.calls)).toHaveLength(3));

    const startedAt = performance.now();
    await app.close();
    expect(performance.now() - startedAt).toBeLessThan(5_000);
    for (const response of await Promise.all(polls)) {
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: "SHUTTING_DOWN" } });
    }
  });

  it("does not let a silent connection hold up closing", async () => {
    const { app } = await openApi();
    const socket = connect({ host: "127.0.0.1", port: await listen(app) });
    onTestFinished(() => void socket.destroy());
    socket.on("error", () => undefined);
    await once(socket, "connect");
    const startedAt = performance.now();
    await app.close();
    expect(performance.now() - startedAt).toBeLessThan(10_000);
  });
});
