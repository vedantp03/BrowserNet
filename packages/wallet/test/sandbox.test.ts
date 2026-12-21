import { CredentialAlreadyUsedError } from "@browsernet/contracts";
import { describe, expect, it } from "vitest";
import { createSandboxWallet } from "../src/index.ts";
import { merchant, otherTotals, spendRequest } from "./requests.ts";

function movableClock(start = "2026-12-21T12:00:00.000Z") {
  let now = Date.parse(start);
  return { clock: () => new Date(now), advance: (ms: number) => void (now += ms) };
}

const HOUR = 60 * 60_000;

describe("sandbox wallet", () => {
  it("issues the documented test card for the exact total", async () => {
    const { clock } = movableClock();
    const wallet = createSandboxWallet({ clock });
    const spend = await wallet.requestSpend(spendRequest());
    expect(spend).toMatchObject({ status: "approved", amount: 5036, currency: "USD", approvalUrl: null });

    const handle = await wallet.credential(spend.id);
    expect(handle).toMatchObject({ brand: "visa", last4: "1984" });
    await handle.use(async (card) => {
      expect(card.number.reveal()).toBe("4000009990001984");
      expect(card.cvc.reveal()).toMatch(/^\d{3}$/);
      expect(card.expYear).toBeGreaterThan(2026);
    });
    expect(JSON.stringify(handle)).not.toContain("4000009990001984");
  });

  it("returns the same spend for the same key, also when the calls overlap", async () => {
    const wallet = createSandboxWallet();
    const spends = await Promise.all([1, 2, 3].map(() => wallet.requestSpend(spendRequest())));
    expect(new Set(spends.map((spend) => spend.id)).size).toBe(1);
    expect((await wallet.requestSpend(spendRequest({ context: `Reworded. ${spendRequest().context}` }))).id).toBe(spends[0]?.id);
    expect((await wallet.requestSpend(spendRequest({ idempotencyKey: "approval-2" }))).id).not.toBe(spends[0]?.id);
  });

  it.each([
    ["total", { totals: otherTotals }],
    ["currency", { currency: "CAD" }],
    ["merchant", { merchant: { ...merchant, id: "other" } }],
    ["merchant origin", { merchant: { ...merchant, origin: "http://localhost:9999" } }],
    ["item", { lines: [{ sku: "BN-SLOW", title: "Ceramic pour-over set", quantity: 1, unitPrice: 4200 }] }],
  ])("rejects a reused key with a different %s", async (_what, change) => {
    const wallet = createSandboxWallet();
    await wallet.requestSpend(spendRequest());
    await expect(wallet.requestSpend(spendRequest(change))).rejects.toThrow(/different terms/);
  });

  it.each([
    ["a short context", { context: "Too short" }, /at least 100/],
    ["totals that do not add up", { totals: { ...otherTotals, total: 1 } }, /add up/],
    ["an empty key", { idempotencyKey: "" }, /idempotency key/],
    ["no lines", { lines: [] }, /at least one line/],
  ])("rejects %s", async (_what, change, message) => {
    await expect(createSandboxWallet().requestSpend(spendRequest(change))).rejects.toThrow(message);
  });

  it("waits for the owner in manual mode", async () => {
    const wallet = createSandboxWallet({ approval: "manual" });
    const spend = await wallet.requestSpend(spendRequest());
    expect(spend.status).toBe("pending");
    expect(spend.approvalUrl).toMatch(/^https:/);
    await expect(wallet.credential(spend.id)).rejects.toThrow(/pending/);

    expect(await wallet.approveSpend(spend.id)).toMatchObject({ status: "approved", approvalUrl: null });
    await expect(wallet.denySpend(spend.id)).rejects.toThrow(/approved/);
    expect((await wallet.credential(spend.id)).last4).toBe("1984");
  });

  it("gives no card for a denied spend", async () => {
    const manual = createSandboxWallet({ approval: "manual" });
    const spend = await manual.requestSpend(spendRequest());
    expect((await manual.denySpend(spend.id)).status).toBe("denied");
    await expect(manual.approveSpend(spend.id)).rejects.toThrow(/denied/);
    await expect(manual.credential(spend.id)).rejects.toThrow(/denied/);

    const denying = createSandboxWallet({ approval: "deny" });
    const denied = await denying.requestSpend(spendRequest());
    expect(denied.status).toBe("denied");
    await expect(denying.credential(denied.id)).rejects.toThrow(/denied/);
  });

  it("expires pending and approved spends, and handles that were already issued", async () => {
    const { clock, advance } = movableClock();
    const wallet = createSandboxWallet({ approval: "manual", clock });
    const pending = await wallet.requestSpend(spendRequest());
    const approved = await wallet.requestSpend(spendRequest({ idempotencyKey: "approval-2" }));
    await wallet.approveSpend(approved.id);
    const handle = await wallet.credential(approved.id);

    advance(HOUR);
    expect((await wallet.getSpend(pending.id)).status).toBe("expired");
    expect((await wallet.getSpend(approved.id)).status).toBe("expired");
    await expect(wallet.approveSpend(pending.id)).rejects.toThrow(/expired/);
    await expect(wallet.credential(approved.id)).rejects.toThrow(/expired/);
    await expect(handle.use(async () => "paid")).rejects.toThrow(/expired/);
  });

  it("cancels, more than once, and stops handles that were already issued", async () => {
    const wallet = createSandboxWallet();
    const spend = await wallet.requestSpend(spendRequest());
    const handle = await wallet.credential(spend.id);
    await wallet.cancel(spend.id);
    await wallet.cancel(spend.id);
    expect((await wallet.getSpend(spend.id)).status).toBe("cancelled");
    await expect(wallet.credential(spend.id)).rejects.toThrow(/cancelled/);
    await expect(handle.use(async () => "paid")).rejects.toThrow(/cancelled/);
    expect((await wallet.requestSpend(spendRequest())).status).toBe("cancelled");
  });

  it("lets only one of several handles use the card", async () => {
    const wallet = createSandboxWallet();
    const spend = await wallet.requestSpend(spendRequest());
    const handles = await Promise.all([1, 2, 3].map(() => wallet.credential(spend.id)));
    const uses = await Promise.allSettled(handles.map((handle) => handle.use(async () => "paid")));
    expect(uses.filter((use) => use.status === "fulfilled")).toHaveLength(1);
    for (const use of uses) if (use.status === "rejected") expect(use.reason).toBeInstanceOf(CredentialAlreadyUsedError);
    await expect(wallet.credential(spend.id)).rejects.toBeInstanceOf(CredentialAlreadyUsedError);
  });

  it("rejects unknown spends, but lets core cancel one that a restart already made unusable", async () => {
    const wallet = createSandboxWallet();
    for (const call of [() => wallet.getSpend("x"), () => wallet.credential("x"), () => wallet.approveSpend("x"), () => wallet.denySpend("x")]) {
      await expect(call()).rejects.toThrow(/no such spend/);
    }
    await expect(wallet.cancel("x")).resolves.toBeUndefined();
  });
});
