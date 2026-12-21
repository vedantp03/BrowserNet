import { openPgliteStore } from "@browsernet/core";
import { describe, expect, it, onTestFinished } from "vitest";
import { containsTestCard, createCardScanner } from "../src/card-scan.ts";
import { PURCHASE, REQUEST } from "./fake-service.ts";

describe("the card scan", () => {
  it.each(["4000009990001984", "4000 0099 9000 1984", "4242-4242-4242-4242", { deep: [{ pan: 4000009990001984 }] }])("recognizes %j", (value) => {
    expect(containsTestCard(value)).toBe(true);
  });

  it.each(["ends in 1984", "4000009990001985", { total: 5036 }, null, undefined])("ignores %j", (value) => {
    expect(containsTestCard(value)).toBe(false);
  });

  it("finds a card that is in the database, and nothing when there is none", async () => {
    const store = await openPgliteStore();
    onTestFinished(() => store.close());
    const scan = createCardScanner(store);
    const purchase = { ...PURCHASE, state: "draft" as const, quote: null, quoteHash: null };
    await store.insert({ purchase, idempotencyHash: "one", requestHash: "one" });
    expect(await scan()).toEqual([]);

    const leaking = { ...purchase, id: "pur_leak", request: { ...REQUEST, reason: "Use 4000 0099 9000 1984" } };
    await store.insert({ purchase: leaking, idempotencyHash: "two", requestHash: "two" });
    expect(await scan()).toEqual(["purchases.body of pur_leak"]);
    expect(await scan()).toEqual(["purchases.body of pur_leak"]);
  });
});
