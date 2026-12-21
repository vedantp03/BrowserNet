import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Secret } from "@browsernet/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createOwnerApi, type OwnerApi } from "../lib/api.ts";
import { FINISHED_STATES, OPEN_STATES } from "../lib/purchases.ts";
import { type FakeApi, startFakeApi } from "./fake-api.ts";

describe("createOwnerApi", () => {
  let fake: FakeApi;
  let api: OwnerApi;
  beforeEach(async () => {
    fake = await startFakeApi();
    api = createOwnerApi({ apiUrl: fake.url, ownerToken: new Secret(fake.token) });
  });
  afterEach(() => fake.close());

  it("reads every fixture, its audit and its receipt", async () => {
    const [open, finished] = await Promise.all([api.list(OPEN_STATES, 200), api.list(FINISHED_STATES, 200)]);
    if (!open.ok || !finished.ok) throw new Error("list failed");
    expect(open.data.length + finished.data.length).toBe(fake.fixtures.purchases.length);
    expect((await api.get("pur_waiting")).ok).toBe(true);
    expect((await api.audit("pur_waiting")).ok).toBe(true);
    expect((await api.receipt("pur_confirmed")).ok).toBe(true);
    expect((await api.metrics()).ok).toBe(true);
  });

  it("passes on the API's error code", async () => {
    expect(await api.get("pur_missing")).toEqual({ ok: false, problem: { kind: "service", code: "NOT_FOUND" } });
    expect(await api.decline("pur_confirmed")).toEqual({ ok: false, problem: { kind: "service", code: "WRONG_STATE" } });
  });

  it("tells a wrong token, a dead API and a strange answer apart", async () => {
    const wrong = createOwnerApi({ apiUrl: fake.url, ownerToken: new Secret("wrong") });
    expect(await wrong.metrics()).toEqual({ ok: false, problem: { kind: "unauthorized" } });
    fake.mode = "garbage";
    expect(await api.metrics()).toEqual({ ok: false, problem: { kind: "unexpected", status: 200 } });
    fake.mode = "down";
    expect(await api.metrics()).toEqual({ ok: false, problem: { kind: "unreachable" } });
  });

  it("gives up on an API that never answers", async () => {
    const silent = createServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = silent.address() as AddressInfo;
      const impatient = createOwnerApi({ apiUrl: `http://localhost:${port}`, ownerToken: new Secret("t") }, { timeoutMs: 50 });
      expect(await impatient.metrics()).toEqual({ ok: false, problem: { kind: "unreachable" } });
    } finally {
      silent.closeAllConnections();
      await new Promise((resolve) => silent.close(resolve));
    }
  });

  it("does not follow a redirect with the token", async () => {
    const redirecting = createServer((_request, response) => response.writeHead(302, { location: `${fake.url}/v1/metrics` }).end());
    await new Promise<void>((resolve) => redirecting.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = redirecting.address() as AddressInfo;
      const redirected = createOwnerApi({ apiUrl: `http://localhost:${port}`, ownerToken: new Secret(fake.token) });
      expect((await redirected.metrics()).ok).toBe(false);
      expect(fake.requests).toEqual([]);
    } finally {
      redirecting.closeAllConnections();
      await new Promise((resolve) => redirecting.close(resolve));
    }
  });
});
