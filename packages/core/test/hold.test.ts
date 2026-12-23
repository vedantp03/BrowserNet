import type { QuoteResult } from "@browsernet/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { agent, ask, askAndQuote, auditOf, cleanUp, eventually, FakeAccount, harness, memoryStore, otherAgent, owner, quoteFor, reach, type HarnessOptions } from "./fakes.ts";

afterEach(cleanUp);

const NOT_CONNECTED: QuoteResult = { kind: "failed", failure: { code: "ACCOUNT_NOT_READY", message: "Your account is not connected." } };

/** The route gives a price once the account is connected and nothing else is missing. */
async function withAccount(options: HarnessOptions = {}) {
  const account = options.account ?? new FakeAccount();
  const store = { quotes: 0, missing: false };
  const opened = await harness({
    account,
    script: {
      quote: (ctx) => {
        store.quotes += 1;
        return account.connectedAt === null || store.missing ? NOT_CONNECTED : { kind: "quoted", quote: quoteFor(ctx), routeState: { sessionId: "s" } };
      },
    },
    ...options,
  });
  return { ...opened, account, shop: store };
}

describe("a purchase that waits for the owner's account", () => {
  it("goes on by itself once the account is connected, as the same purchase", async () => {
    const { service, account } = await withAccount();
    const { id } = await ask(service);
    const waiting = await reach(service, id, "on_hold");
    expect(waiting).toMatchObject({ failure: null, settledAt: null, quote: null, hold: { message: "Your account is not connected." } });
    // The agent that asked for it can tell what it waits for.
    expect((await service.getPurchase(agent, id)).hold?.message).toBe("Your account is not connected.");
    account.connect();
    expect(await reach(service, id, "awaiting_approval")).toMatchObject({ id, hold: null });
    const audit = await auditOf(service, id);
    expect(audit.intact).toBe(true);
    expect(audit.events.map(({ type }) => type).filter((type) => type.startsWith("state."))).toEqual(["state.draft", "state.on_hold", "state.draft", "state.quoted", "state.awaiting_approval"]);
  });

  it("tries again when the owner says so, and only the owner can", async () => {
    const { service, account, shop } = await withAccount();
    account.connect();
    shop.missing = true;
    const { id } = await ask(service);
    const first = await reach(service, id, "on_hold");
    await expect(service.retry(agent, id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(service.retry(otherAgent, id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await service.retry(owner, id);
    await eventually(async () => ((await service.getPurchase(owner, id)).hold?.since ?? "") > (first.hold?.since ?? ""), "it was tried again");
    shop.missing = false;
    await service.retry(owner, id);
    const { quoteHash } = await reach(service, id, "awaiting_approval");
    const before = shop.quotes;
    // It changes nothing for a purchase that waits for something else.
    expect(await service.retry(owner, id)).toMatchObject({ state: "awaiting_approval", quoteHash });
    expect(shop.quotes).toBe(before);
  });

  it("says what the item is called while there is no quote, in words that were made safe", async () => {
    const listing = { title: "Warm\u202E  Socks", price: 999, currency: "USD" };
    let answer: QuoteResult = { ...NOT_CONNECTED, merchantName: "Merinos\n", listing };
    const { service, account } = await withAccount({ script: { quote: () => answer } });
    const { id } = await ask(service);
    const named = { merchantName: "Merinos", listing: { title: "Warm Socks", price: 999, currency: "USD" } };
    expect(await reach(service, id, "on_hold")).toMatchObject(named);
    answer = { kind: "failed", failure: { code: "OUT_OF_STOCK", message: "Gone." }, listing: { ...listing, price: -1 } };
    account.connect();
    // What cannot be right changes nothing about what is known.
    expect(await reach(service, id, "failed")).toMatchObject(named);
  });

  it("does not keep BrowserNet from stopping while nobody can say how the account is", async () => {
    const account = new FakeAccount();
    const { service } = await withAccount({ account });
    const { id } = await ask(service);
    await reach(service, id, "on_hold");
    let asked = 0;
    account.status = () => ((asked += 1), new Promise(() => undefined));
    account.connect();
    await eventually(async () => asked > 0, "the account was asked");
    await service.stop();
  });

  it("can be called off, and then stays that way", async () => {
    const { service, account } = await withAccount();
    const mine = await ask(service);
    const theirs = await ask(service);
    await reach(service, mine.id, "on_hold");
    await reach(service, theirs.id, "on_hold");
    await service.cancel(agent, mine.id);
    account.connect();
    await reach(service, theirs.id, "awaiting_approval");
    expect(await service.getPurchase(owner, mine.id)).toMatchObject({ state: "abandoned", hold: null });
  });

  it("goes on after a restart when the account was connected in between", async () => {
    const store = await memoryStore();
    const account = new FakeAccount();
    const { service } = await withAccount({ store, account });
    const { id } = await ask(service);
    await reach(service, id, "on_hold");
    await service.stop();
    expect(account.followers).toBe(0);
    account.connect();
    const next = await withAccount({ store, account });
    await reach(next.service, id, "awaiting_approval");
  });

  it("ends as failed when nothing happens for long enough", async () => {
    const { service } = await withAccount({ timing: { holdTtlMs: 200 } });
    const { id } = await ask(service);
    expect((await reach(service, id, "failed")).failure).toEqual({ code: "ACCOUNT_NOT_READY", message: "Your account is not connected." });
  });

  it("counts as waiting, so that an agent cannot pile them up", async () => {
    const { service } = await withAccount({ policy: { maxWaitingPerAgent: 2 } });
    for (let i = 0; i < 2; i += 1) await reach(service, (await ask(service)).id, "on_hold");
    await expect(ask(service)).rejects.toMatchObject({ code: "TOO_MANY_WAITING" });
  });

  it("fails at once where there is no account to wait for", async () => {
    const { service } = await harness({ script: { quote: () => NOT_CONNECTED } });
    expect((await reach(service, (await ask(service)).id, "failed")).failure?.code).toBe("ACCOUNT_NOT_READY");
  });

  it("leaves other purchases alone", async () => {
    const { service, account, shop } = await withAccount();
    account.connect();
    const { id, quoteHash } = await askAndQuote(service);
    const before = shop.quotes;
    account.connect();
    expect(await service.getPurchase(owner, id)).toMatchObject({ state: "awaiting_approval", quoteHash });
    expect(shop.quotes).toBe(before);
  });
});
