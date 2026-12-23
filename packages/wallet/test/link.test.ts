import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { CredentialAlreadyUsedError, type SpendStatus } from "@browsernet/contracts";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createLinkTestWallet, type CommandRunner } from "../src/index.ts";
import { linkArgs, runCommand } from "../src/link-cli.ts";
import { createFakeLinkCli, type FakeBehavior } from "./fake-link-cli.ts";
import { otherTotals, spendRequest } from "./requests.ts";

let cli: Awaited<ReturnType<typeof createFakeLinkCli>>;
let workDir: string;

beforeEach(async () => {
  cli = await createFakeLinkCli();
  workDir = await mkdtemp(join(tmpdir(), "link-wallet-test-"));
});

afterEach(async () => {
  await cli.close();
  await rm(workDir, { recursive: true, force: true });
});

const wallet = (run?: CommandRunner) => createLinkTestWallet({ binary: cli.binary, workDir, ...(run && { run }) });

/** Shorter than the real timeout, but long enough for the fake to start on a busy machine. */
const impatient: CommandRunner = (file, args, options) => runCommand(file, args, { ...options, timeoutMs: 4_000 });

async function rejection(work: Promise<unknown>): Promise<Error> {
  const error = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (!(error instanceof Error)) throw new Error("expected a rejection with an Error");
  return error;
}

function expectNoCard(error: Error): void {
  const printed = [inspect(error, { depth: 9, showHidden: true }), error.stack, JSON.stringify(error)].join("\n");
  for (const secret of ["4000009990001984", "4111111111111111", "737", "Jenny", "94015"]) expect(printed).not.toContain(secret);
}

async function approvedSpend(behavior: FakeBehavior = {}) {
  const link = wallet();
  const spend = await link.requestSpend(spendRequest());
  await cli.behave({ status: "approved", ...behavior });
  return { link, id: spend.id };
}

describe("command line", () => {
  it("is never built without test mode", () => {
    expect(() => linkArgs({ action: "create", test: false })).toThrow(/--test/);
    expect(linkArgs({ action: "retrieve", id: "lsrq_1", test: true })).toEqual(["spend-request", "retrieve", "lsrq_1", "--format", "json"]);
    expect(linkArgs({ action: "create", test: true })).toEqual(["spend-request", "create", "--format", "json", "--test"]);
  });

  it("does not hand on what BrowserNet itself is set up with", async () => {
    const names = ["BROWSERNET_OWNER_TOKEN", "SHOP_CLIENT_SECRET", "PHOTON_API_KEY", "LINK_SETTING"];
    for (const name of names) vi.stubEnv(name, "a value");
    onTestFinished(() => void vi.unstubAllEnvs());
    const { stdout } = await runCommand(process.execPath, ["-p", "JSON.stringify(Object.keys(process.env))"], { timeoutMs: 10_000, maxOutputBytes: 100_000 });
    const passed: unknown = JSON.parse(stdout);
    expect(passed).toEqual(expect.arrayContaining(["LINK_SETTING", "PATH"]));
    for (const name of names.slice(0, 3)) expect(passed).not.toContain(name);
  });

  it("refuses values that look like options", () => {
    expect(() => linkArgs({ action: "create", flags: [["--context", "--force"]], test: true })).toThrow(/starts with a dash/);
  });

  it("passes the terms as separate arguments, and --test to the only command that accepts it", async () => {
    const link = wallet();
    const title = "Shelf, unit_amount:1; $(touch pwned) `id`\u0000\n";
    const spend = await link.requestSpend(spendRequest({ lines: [{ sku: "BN-OK", title, quantity: 2, unitPrice: 2100 }] }));
    await link.getSpend(spend.id);
    await link.cancel(spend.id);

    const calls = await cli.calls();
    expect(calls.map((call) => call[1])).toEqual(["create", "retrieve", "retrieve", "cancel", "retrieve"]);
    for (const call of calls) expect(call.filter((arg) => arg === "--test")).toHaveLength(call[1] === "create" ? 1 : 0);

    const create = calls[0] ?? [];
    const valueOf = (flag: string) => create[create.indexOf(flag) + 1];
    expect(valueOf("--amount")).toBe("5036");
    expect(valueOf("--currency")).toBe("usd");
    expect(valueOf("--buffer-amount")).toBe("0");
    expect(valueOf("--idempotency-key")).toBe("approval-1");
    expect(valueOf("--merchant-url")).toBe("http://localhost:4300");
    expect(valueOf("--line-item")).toBe("name:Shelf unit_amount 1; $(touch pwned) `id`,unit_amount:2100,quantity:2,sku:BN-OK");
    expect(create.filter((_, i) => create[i - 1] === "--total")).toEqual([
      "type:subtotal,display_text:Subtotal,amount:4200",
      "type:shipping,display_text:Shipping,amount:500",
      "type:tax,display_text:Tax,amount:336",
      "type:total,display_text:Total,amount:5036",
    ]);
  });
});

describe("requesting a spend", () => {
  describe("with a CLI that cannot turn the buffer off", () => {
    it("asks for no buffer first, then accepts Link's in test mode and reports the most that can be charged", async () => {
      await cli.behave({ noBufferFlag: true });
      const link = wallet();
      const spend = await link.requestSpend(spendRequest());
      expect(spend).toMatchObject({ status: "pending", amount: 5036, maxCharge: 6043 });
      const calls = await cli.calls();
      expect(calls.map((call) => [call[1], call.includes("--buffer-amount"), call.includes("--test")])).toEqual([["create", true, true], ["create", false, true]]);
      expect(await link.getSpend(spend.id)).toMatchObject({ maxCharge: 6043 });
    });

    it.each<[string, Record<string, unknown>, RegExp]>([
      ["does not report", { buffer_amount: null }, /zero overcharge buffer/],
      ["reports as larger than the amount", { buffer_amount: 5037 }, /zero overcharge buffer/],
      ["reports as negative", { buffer_amount: -1 }, /zero overcharge buffer/],
    ])("refuses and cancels a request whose buffer Link %s", async (_what, override, message) => {
      await cli.behave({ noBufferFlag: true, override });
      await expect(wallet().requestSpend(spendRequest())).rejects.toThrow(message);
      expect((await cli.calls()).some((call) => call[1] === "cancel")).toBe(true);
    });

    it("refuses the card when the buffer has changed since it was requested", async () => {
      await cli.behave({ noBufferFlag: true });
      const link = wallet();
      const { id } = await link.requestSpend(spendRequest());
      await cli.behave({ noBufferFlag: true, status: "approved", override: { buffer_amount: 1008 } });
      await expect(link.credential(id)).rejects.toThrow(/buffer changed/);
    });

    it("does not take any other failure for a missing option", async () => {
      await cli.behave({ noBufferFlag: false, crash: "create" });
      await expect(wallet().requestSpend(spendRequest())).rejects.toThrow(/exit code 1/);
      expect(await cli.calls()).toHaveLength(1);
    });
  });

  it("returns the pending request with its approval URL", async () => {
    expect(await wallet().requestSpend(spendRequest())).toEqual({
      id: "lsrq_1",
      status: "pending",
      approvalUrl: "https://app.link.com/activity/approve/lsrq_1",
      amount: 5036,
      maxCharge: 5036,
      currency: "USD",
      expiresAt: null,
    });
  });

  it("is idempotent per key and rejects other terms", async () => {
    const link = wallet();
    const spends = await Promise.all([link.requestSpend(spendRequest()), link.requestSpend(spendRequest())]);
    expect(spends.map((spend) => spend.id)).toEqual(["lsrq_1", "lsrq_1"]);
    expect((await cli.calls()).filter((call) => call[1] === "create")).toHaveLength(1);
    await expect(link.requestSpend(spendRequest({ totals: otherTotals }))).rejects.toThrow(/different terms/);
  });

  it("finds the same request after a lost answer and after a restart", async () => {
    const link = wallet();
    await cli.behave({ crash: "create" });
    expectNoCard(await rejection(link.requestSpend(spendRequest())));
    await cli.behave({});
    expect((await link.requestSpend(spendRequest())).id).toBe("lsrq_1");
    expect((await wallet().requestSpend(spendRequest())).id).toBe("lsrq_1");
  });

  it("refuses other terms for a key that Link knows from before a restart", async () => {
    await wallet().requestSpend(spendRequest());
    await expect(wallet().requestSpend(spendRequest({ totals: otherTotals }))).rejects.toThrow(/amount is not the approved total/);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["a buffer", { buffer_amount: 250 }, /zero overcharge buffer/],
    ["an unreported buffer", { buffer_amount: null }, /zero overcharge buffer/],
    ["a higher amount", { amount: 5037 }, /amount/],
    ["a lower amount", { amount: 5035 }, /amount/],
    ["another currency", { currency: "cad" }, /currency/],
    ["another merchant", { merchant_url: "https://elsewhere.example" }, /merchant/],
    ["a recurring card", { recurring: { interval: "month", interval_count: 1 } }, /recurring/],
    ["another credential", { credential_type: "link_pay_token" }, /card/],
    ["live mode", { livemode: true }, /test mode/],
  ])("refuses and cancels a request that comes back with %s", async (_what, override, message) => {
    await cli.behave({ override });
    const link = wallet();
    await expect(link.requestSpend(spendRequest())).rejects.toThrow(message);
    expect((await cli.calls()).some((call) => call[1] === "cancel" && call[2] === "lsrq_1")).toBe(true);
    await cli.behave({ status: "approved" });
    await expect(link.credential("lsrq_1")).rejects.toThrow();
  });

  it("fails when the CLI prints something undocumented", async () => {
    await cli.behave({ status: "brand_new_status" });
    await expect(wallet().requestSpend(spendRequest())).rejects.toThrow(/documented shape/);
  });
});

describe("status", () => {
  it.each<[string, SpendStatus]>([
    ["created", "pending"],
    ["pending_approval", "pending"],
    ["requires_action", "failed"],
    ["approved", "approved"],
    ["submitted", "approved"],
    ["succeeded", "approved"],
    ["failed", "failed"],
    ["denied", "denied"],
    ["expired", "expired"],
    ["canceled", "cancelled"],
  ])("maps %s to %s", async (status, expected) => {
    const link = wallet();
    const { id } = await link.requestSpend(spendRequest());
    await cli.behave({ status });
    expect((await link.getSpend(id)).status).toBe(expected);
    if (status !== "approved") await expect(link.credential(id)).rejects.toThrow(new RegExp(status));
    expect(await cli.cardDirectories()).toEqual([]);
  });

  it.each<[string, SpendStatus]>([
    ["auto_resume", "pending"],
    ["create_new_spend_request", "failed"],
    ["create_new_spend_request_after_completion", "failed"],
    ["something_new", "failed"],
  ])("maps the resolution %s to %s", async (resolution, expected) => {
    const link = wallet();
    const { id } = await link.requestSpend(spendRequest());
    const next_action = { type: "three_d_secure", resolution, display_message: "Confirm", action_url: "https://hooks.stripe.com/3ds/1", expires_at: null };
    await cli.behave({ status: "requires_action", override: { status_details: { requires_action: { next_action } } } });
    const spend = await link.getSpend(id);
    expect(spend.status).toBe(expected);
    expect(spend.approvalUrl).toBe(expected === "pending" ? "https://hooks.stripe.com/3ds/1" : null);
  });
});

describe("card", () => {
  it.each([false, true])("is read from a private file that is gone afterwards (card alone: %s)", async (bareCardFile) => {
    const { link, id } = await approvedSpend({ bareCardFile });
    const handle = await link.credential(id);
    expect(handle).toMatchObject({ brand: "visa", last4: "1984" });
    expect(await readdir(workDir)).toEqual([]);
    const [used] = await cli.cardDirectories();
    expect(used?.mode).toBe("700");
    expect(used?.directory.startsWith(workDir)).toBe(true);

    expect(inspect(handle, { depth: 9, showHidden: true })).not.toContain("4000009990001984");
    const card = await handle.use(async (details) => ({ ...details, number: details.number.reveal(), cvc: details.cvc.reveal() }));
    expect(card).toEqual({ number: "4000009990001984", cvc: "737", expMonth: 6, expYear: 2031, name: "Jenny Rosen", postalCode: "94015" });
  });

  it("can be used through one handle only", async () => {
    const { link, id } = await approvedSpend();
    const handles = await Promise.all([link.credential(id), link.credential(id)]);
    const uses = await Promise.allSettled(handles.map((handle) => handle.use(async () => "paid")));
    expect(uses.map((use) => use.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(link.credential(id)).rejects.toBeInstanceOf(CredentialAlreadyUsedError);
  });

  it.each<[string, FakeBehavior, RegExp]>([
    ["the CLI fails after writing it", { crash: "card" }, /exit code 1/],
    ["the file is not JSON", { cardFileText: '{"number":"4000009990001984","cvc":"737"' }, /not valid JSON/],
    ["the file has another shape", { cardFileText: '{"number":"4000009990001984","cvc":737}' }, /documented shape/],
    ["the file is readable by others", { cardFileMode: 0o644 }, /permissions/],
    ["the file is too large", { cardFileText: "4000009990001984".repeat(10_000) }, /too large/],
    ["the card is not a known test card", { card: { number: "4111111111111111" } }, /not a known test card/],
    ["the card is no longer valid", { card: { valid_until: "2020-01-01T00:00:00Z" } }, /expired/],
    ["the request has expired", { override: { expires_at: "2020-01-01T00:00:00Z" } }, /expired/],
    ["the buffer changed after approval", { override: { buffer_amount: 100 } }, /buffer/],
  ])("is refused, deleted and kept out of the error when %s", async (_what, behavior, message) => {
    const { link, id } = await approvedSpend(behavior);
    const error = await rejection(link.credential(id));
    expect(error.message).toMatch(message);
    expectNoCard(error);
    expect(await readdir(workDir)).toEqual([]);
  });

  it("is deleted when the CLI hangs after writing it", async () => {
    const link = wallet(impatient);
    const { id } = await link.requestSpend(spendRequest());
    await cli.behave({ status: "approved", hang: "card" });
    const error = await rejection(link.credential(id));
    expect(error.message).toMatch(/timed out/);
    expect(await cli.cardDirectories()).toHaveLength(1);
    expect(await readdir(workDir)).toEqual([]);
  });

  it("is not available for a spend this process did not request", async () => {
    const { id } = await approvedSpend();
    await expect(wallet().credential(id)).rejects.toThrow(/terms cannot be checked/);
    await expect(wallet().credential("--force")).rejects.toThrow();
  });
});

describe("cancel", () => {
  it("cancels at Link and stops issued handles", async () => {
    const { link, id } = await approvedSpend();
    const handle = await link.credential(id);
    await cli.behave({});
    await link.cancel(id);
    expect((await link.getSpend(id)).status).toBe("cancelled");
    await expect(handle.use(async () => "paid")).rejects.toThrow(/cancelled/);
    await expect(link.credential(id)).rejects.toThrow(/cancelled/);
  });

  it("leaves finished requests alone", async () => {
    const link = wallet();
    const { id } = await link.requestSpend(spendRequest());
    await cli.behave({ status: "denied" });
    await link.cancel(id);
    expect((await cli.calls()).some((call) => call[1] === "cancel")).toBe(false);
  });

  it("succeeds when only the answer was lost, and fails when the request is still open", async () => {
    const link = wallet();
    const first = await link.requestSpend(spendRequest());
    await cli.behave({ crash: "cancel" });
    await link.cancel(first.id);

    await cli.behave({});
    const second = await link.requestSpend(spendRequest({ idempotencyKey: "approval-2" }));
    await cli.behave({ status: "approved", ignoreCancel: true });
    await expect(link.cancel(second.id)).rejects.toThrow(/did not cancel/);
    await expect(link.credential(second.id)).rejects.toThrow(/cancelled/);
  });
});

describe("running the CLI", () => {
  it("stops a command that hangs or prints too much", async () => {
    await cli.behave({ hang: "create" });
    await expect(wallet(impatient).requestSpend(spendRequest())).rejects.toThrow(/timed out/);
    await cli.behave({ flood: true });
    await expect(wallet().requestSpend(spendRequest())).rejects.toThrow(/too much output/);
  });

  it("reports a missing binary", async () => {
    await expect(createLinkTestWallet({ binary: join(workDir, "missing"), workDir }).requestSpend(spendRequest())).rejects.toThrow(/could not be started/);
  });

  it("does not repeat what an injected runner puts into its error", async () => {
    const leaky: CommandRunner = async () => {
      throw new Error("stdout was 4000009990001984 737 Jenny");
    };
    const error = await rejection(wallet(leaky).requestSpend(spendRequest()));
    expect(error.message).toMatch(/could not be run/);
    expectNoCard(error);
  });
});
