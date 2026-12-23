import { SERVICE_ERROR_CODES } from "@browsernet/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Secret } from "@browsernet/contracts";
import { type ApiProblem, createOwnerApi, type OwnerApi } from "../lib/api.ts";
import { type ApiSource, approve, callOff, checkNow, claimOrder, decline, retry } from "../lib/decide.ts";
import { type FakeApi, startFakeApi } from "./fake-api.ts";

const headers = new Headers({ host: "localhost:4200", origin: "http://localhost:4200" });
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(values)) data.set(name, value);
  return data;
};

describe("decisions against the API", () => {
  let fake: FakeApi;
  let api: OwnerApi;
  let source: ApiSource;

  beforeEach(async () => {
    fake = await startFakeApi();
    api = createOwnerApi({ apiUrl: fake.url, ownerToken: new Secret(fake.token) });
    source = async () => ({ ok: true, api });
  });
  afterEach(() => fake.close());

  const shown = (id = "pur_waiting") => ({ purchaseId: id, quoteHash: fake.find(id).quoteHash ?? "" });

  it("approves with exactly one request that carries the displayed hash", async () => {
    const displayed = shown();
    expect(await approve(headers, form(displayed), source)).toEqual({ kind: "done" });
    expect(fake.requests).toEqual([{ method: "POST", path: "/v1/purchases/pur_waiting/approve", body: JSON.stringify({ quoteHash: displayed.quoteHash }) }]);
    expect(fake.find("pur_waiting").state).toBe("approved");
  });

  it("sends the old hash when the quote has moved on, and neither looks up nor retries the new one", async () => {
    const displayed = shown();
    fake.requote("pur_waiting");
    expect(await approve(headers, form(displayed), source)).toEqual({ kind: "quote_changed", quoteHash: displayed.quoteHash });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.body).toContain(displayed.quoteHash);
    expect(fake.find("pur_waiting").state).toBe("awaiting_approval");
  });

  it("declines", async () => {
    expect(await decline(headers, form({ purchaseId: "pur_waiting" }), source)).toEqual({ kind: "done" });
    expect(fake.find("pur_waiting").state).toBe("abandoned");
  });

  it("calls off a purchase that the owner was going to pay, and asks the store on request", async () => {
    expect(await checkNow(headers, form({ purchaseId: "pur_topay" }), source)).toEqual({ kind: "done", value: null });
    expect(await callOff(headers, form({ purchaseId: "pur_topay" }), source)).toEqual({ kind: "done", value: null });
    expect(fake.requests.map(({ path }) => path)).toEqual(["/v1/purchases/pur_topay/check", "/v1/purchases/pur_topay/cancel"]);
    expect(fake.find("pur_topay").state).toBe("abandoned");
    expect(await callOff(headers, form({ purchaseId: "pur_paid" }), source)).toMatchObject({ kind: "refused", message: expect.stringContaining("was not called off") });
    expect(await checkNow(headers, form({ purchaseId: "pur_missing" }), source)).toMatchObject({ kind: "refused" });
  });

  it("passes on which order the owner picked", async () => {
    const pick = (orderId: string) => claimOrder(headers, form({ purchaseId: "pur_which", orderId }), source);
    expect(await pick("history-9999")).toMatchObject({ kind: "refused", message: expect.stringContaining("can no longer be chosen") });
    expect(await pick("")).toMatchObject({ kind: "refused" });
    expect(await pick("history-1052")).toEqual({ kind: "done", value: null });
    expect(fake.requests.map(({ body }) => body)).toEqual([JSON.stringify({ orderId: "history-9999" }), JSON.stringify({ orderId: "history-1052" })]);
    expect(fake.find("pur_which")).toMatchObject({ state: "confirmed", order: { label: "#1052" } });
  });

  it("explains a purchase that has moved on", async () => {
    const result = await approve(headers, form(shown("pur_submitted")), source);
    expect(result).toMatchObject({ kind: "refused", message: expect.stringContaining("already moved on") });
  });

  it("admits that it does not know when no answer comes back", async () => {
    fake.mode = "down";
    const result = await approve(headers, form(shown()), source);
    expect(result).toMatchObject({ kind: "refused", message: expect.stringContaining("may or may not have been recorded") });
  });
});

describe("requests that must never reach the API", () => {
  const good = { purchaseId: "pur_1", quoteHash: "a".repeat(64), orderId: "1" };
  const never = () => {
    const source = vi.fn<ApiSource>(async () => {
      throw new Error("the API was contacted");
    });
    return source;
  };

  it.each<[string, Record<string, string>]>([
    ["another site", { host: "localhost:4200", origin: "https://evil.example" }],
    ["another local app", { host: "localhost:4200", origin: "http://localhost:3000" }],
    ["a rebound name", { host: "evil.example", origin: "http://evil.example" }],
    ["no origin", { host: "localhost:4200" }],
  ])("from %s", async (_name, values) => {
    const source = never();
    for (const decide of [approve, decline, callOff, checkNow, claimOrder]) {
      expect(await decide(new Headers(values), form(good), source)).toMatchObject({ kind: "refused", message: expect.stringContaining("did not come from") });
    }
    expect(source).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, string>]>([
    ["no hash", { purchaseId: "pur_1" }],
    ["a short hash", { ...good, quoteHash: "abc" }],
    ["no purchase", { quoteHash: good.quoteHash }],
    ["a path in the id", { ...good, purchaseId: "../metrics" }],
    ["an id with a query", { ...good, purchaseId: "pur_1?x=1" }],
  ])("with %s", async (_name, values) => {
    const source = never();
    expect(await approve(headers, form(values), source)).toMatchObject({ kind: "refused" });
    expect(source).not.toHaveBeenCalled();
  });

  it("without a token", async () => {
    const result = await approve(headers, form(good), async () => ({ ok: false, problem: { kind: "token_missing" } }));
    expect(result).toMatchObject({ kind: "refused", message: expect.stringContaining("nothing was sent") });
  });
});

describe("every way the API can turn a decision down", () => {
  const problems: ApiProblem[] = [
    ...SERVICE_ERROR_CODES.map((code) => ({ kind: "service", code }) as const),
    { kind: "unauthorized" },
    { kind: "unreachable" },
    { kind: "unexpected", status: 500 },
  ];

  it.each(problems)("%o is never reported as done", async (problem) => {
    const refuse = async () => ({ ok: false, problem }) as const;
    const source: ApiSource = async () => ({ ok: true, api: { approve: refuse, decline: refuse, cancel: refuse, check: refuse, retry: refuse, claim: refuse } });
    const values = form({ purchaseId: "pur_1", quoteHash: "a".repeat(64), orderId: "1" });
    expect((await approve(headers, values, source)).kind).not.toBe("done");
    for (const send of [decline, callOff, checkNow, retry, claimOrder]) expect((await send(headers, values, source)).kind).not.toBe("done");
  });
});
