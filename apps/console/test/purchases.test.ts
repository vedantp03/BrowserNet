import { PURCHASE_STATES, type Purchase } from "@browsernet/contracts";
import { describe, expect, it } from "vitest";
import { cautionCopy, FINISHED_STATES, groupOpen, headline, inProgress, mayChange, OPEN_STATES, paymentFact, splitCancelled, versionOf } from "../lib/purchases.ts";
import { toTimeline } from "../lib/timeline.ts";
import { auditFor, makeFixtures } from "./fixtures.ts";

const NOW = Date.parse("2026-12-21T17:00:00.000Z");
const { purchases } = makeFixtures(NOW);
const find = (id: string): Purchase => {
  const purchase = purchases.find((candidate) => candidate.id === id);
  if (!purchase) throw new Error(id);
  return purchase;
};

describe("grouping", () => {
  it("puts every state in exactly one of open and finished", () => {
    expect([...OPEN_STATES, ...FINISHED_STATES].sort()).toEqual([...PURCHASE_STATES].sort());
    expect(OPEN_STATES).toContain("handed_off");
  });

  it("lists the quote that expires first at the top", () => {
    expect(groupOpen(purchases).waiting.map((purchase) => purchase.id)).toEqual(["pur_waiting", "pur_multi"]);
  });

  it("lists what needs the owner before what BrowserNet is doing", () => {
    const active = groupOpen(purchases).active;
    const needsOwner = active.map((purchase) => purchase.state === "handed_off" || purchase.walletApprovalUrl !== null);
    expect(needsOwner).toEqual([true, true, true, true, false, false, false, false]);
  });

  it("stops refreshing when everything has settled", () => {
    expect(inProgress([find("pur_submitted"), find("pur_confirmed")])).toBe(true);
    expect(inProgress([find("pur_confirmed"), find("pur_unknown"), find("pur_abandoned")])).toBe(false);
  });
});

describe("orders after they were confirmed", () => {
  it("sets recent cancellations apart from the rest of the history", () => {
    const { cancelled, rest } = splitCancelled(purchases, NOW);
    expect(cancelled.map(({ id }) => id)).toEqual(["pur_cancelled", "pur_unrefunded"]);
    expect(cancelled.length + rest.length).toBe(purchases.length);
    expect(splitCancelled(purchases, NOW + 8 * 24 * 3_600_000).cancelled).toEqual([]);
  });

  it("keeps an eye on what the merchant can still change", () => {
    expect(mayChange([find("pur_confirmed")])).toBe(true);
    expect(mayChange([find("pur_abandoned"), find("pur_failed_OVER_CAP")])).toBe(false);
  });

  it("does not refresh a list only because an order was looked at", () => {
    const purchase = find("pur_confirmed");
    const looked = { ...purchase, orderCheckedAt: "2026-12-21T18:00:00.000Z" };
    expect(versionOf([looked])).toBe(versionOf([purchase]));
    expect(versionOf({ purchase: looked, audit: null })).not.toBe(versionOf({ purchase, audit: null }));
  });

  it("words what the owner should know before paying", () => {
    const similar = { code: "SIMILAR_PURCHASE", purchaseId: "pur_1", agentId: "a", at: "2026-12-20T17:00:00.000Z" } as const;
    expect(cautionCopy({ ...similar, state: "confirmed" }, "Shop").text).toMatch(/^You already bought this item here/);
    expect(cautionCopy({ ...similar, state: "handed_off" }, "Shop")).toMatchObject({ text: expect.stringMatching(/^You may already have paid/), purchaseId: "pur_1" });
    expect(cautionCopy({ code: "MERCHANT_CANCELS_ORDERS", cancelled: 2, orders: 5 }, "Shop").text).toBe("Shop cancelled 2 of the last 5 orders that BrowserNet placed there, after confirming them.");
    expect(cautionCopy({ code: "MERCHANT_CANCELS_ORDERS", cancelled: 1, orders: 1 }, "Shop").text).toBe("Shop cancelled the only order that BrowserNet placed there, after confirming it.");
  });
});

describe("what the owner is told", () => {
  it("names the merchant and the exact total", () => {
    expect(headline(find("pur_waiting"))).toBe("Pay Sandbox Store $50.36?");
    expect(headline(find("pur_unknown"))).toBe("Payment may have gone through");
  });

  it("never claims that nothing was paid once a payment was submitted", () => {
    for (const purchase of purchases) {
      const fact = paymentFact(purchase);
      if (purchase.submittedAt === null) expect(fact).toBe("No payment was submitted.");
      else expect(fact).toMatch(/^A payment was submitted once/);
    }
    expect(paymentFact(find("pur_unknown"))).toContain("Nobody has confirmed");
  });
});

describe("versionOf", () => {
  it("changes with the purchase and with its audit log", () => {
    const purchase = find("pur_submitted");
    const events = auditFor(purchase.id, ["draft", "quoted"], NOW);
    const base = versionOf({ purchase, audit: { events, intact: true } });
    expect(versionOf({ purchase, audit: { events, intact: true } })).toBe(base);
    expect(versionOf({ purchase, audit: { events: events.slice(0, 1), intact: true } })).not.toBe(base);
    expect(versionOf({ purchase: { ...purchase, state: "confirmed" }, audit: { events, intact: true } })).not.toBe(base);
  });
});

describe("toTimeline", () => {
  const event = (type: string, data: Record<string, unknown> = {}, actor: "owner" | "agent" | "system" = "system") => {
    const [first] = auditFor("pur_1", ["draft"], NOW);
    if (!first) throw new Error("no event");
    return { ...first, type, data, actor };
  };
  const one = (...args: Parameters<typeof event>) => toTimeline([event(...args)])[0];

  it("explains why a purchase stopped", () => {
    expect(one("state.failed", { code: "OUT_OF_STOCK" })).toMatchObject({ text: "BrowserNet stopped the purchase.", detail: "Out of stock" });
    expect(one("state.handed_off", { reason: "OUTCOME_UNKNOWN" })).toMatchObject({ detail: "Payment may have gone through" });
  });

  it("says who called it off", () => {
    expect(one("state.abandoned", {}, "owner")?.text).toBe("You declined the purchase.");
    expect(one("state.abandoned", {}, "agent")?.text).toBe("The agent called the purchase off.");
    expect(one("state.abandoned")?.text).toBe("The purchase was called off.");
  });

  it("keeps an unknown event readable and leaves its data out", () => {
    const entry = one("policy.brand_new_rule", { html: "<b>merchant text</b>" });
    expect(entry).toMatchObject({ text: "Policy: brand new rule", detail: "Recorded by BrowserNet" });
    expect(one("constructor")).toMatchObject({ text: "Constructor" });
    expect(one("state.unheard_of")).toMatchObject({ text: "State: unheard of" });
  });

  it("sorts by sequence", () => {
    const events = auditFor("pur_1", ["draft", "quoted", "awaiting_approval"], NOW);
    expect(toTimeline(events.toReversed()).map((entry) => entry.seq)).toEqual([1, 2, 3]);
  });
});
