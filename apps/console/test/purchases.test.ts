import { PURCHASE_STATES, type Purchase } from "@browsernet/contracts";
import { describe, expect, it } from "vitest";
import { stateSentence } from "../lib/copy.ts";
import { timesIn } from "../lib/format.ts";
import { cautionCopy, connectionsVersion, explanation, FINISHED_STATES, groupOpen, headline, inProgress, itemSummary, listVersion, needsWaking, OPEN_STATES, paymentFact, splitCancelled, textsVersion, versionOf } from "../lib/purchases.ts";
import { toTimeline } from "../lib/timeline.ts";
import { auditFor, makeAgents, makeFixtures, STORE_ACCOUNTS, TEXTS } from "./fixtures.ts";

const NOW = Date.parse("2026-12-21T17:00:00.000Z");
const { purchases } = makeFixtures(NOW);
const find = (id: string): Purchase => {
  const purchase = purchases.find((candidate) => candidate.id === id);
  if (!purchase) throw new Error(id);
  return purchase;
};

const { dayTime } = timesIn({ name: "America/New_York", isGuess: false });

describe("grouping", () => {
  it("puts every state in exactly one of open and finished", () => {
    expect([...OPEN_STATES, ...FINISHED_STATES].sort()).toEqual([...PURCHASE_STATES].sort());
    expect(OPEN_STATES).toContain("handed_off");
  });

  it("lists the quote that expires first at the top", () => {
    expect(groupOpen(purchases).waiting.map((purchase) => purchase.id)).toEqual(["pur_waiting", "pur_multi", "pur_store", "pur_play", "pur_used"]);
  });

  it("lists what needs the owner before what BrowserNet is doing", () => {
    const active = groupOpen(purchases).active;
    const needsOwner = active.map((purchase) => purchase.state === "handed_off" || purchase.state === "on_hold" || purchase.walletApprovalUrl !== null);
    expect(needsOwner).toEqual([true, true, true, true, true, true, true, true, false, false, false, false]);
    expect(active.map(({ id }) => id)).toEqual(expect.arrayContaining(["pur_over", "pur_which"]));
  });

  it("sets apart what is ready to pay, and keeps watching it for the order", () => {
    const { toPay, active } = groupOpen(purchases);
    expect(toPay.map(({ id }) => id)).toEqual(["pur_topay", "pur_maybe"]);
    expect(active.map(({ id }) => id)).not.toContain("pur_topay");
    expect(inProgress([find("pur_topay")])).toBe(true);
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

  it("does not refresh a list only because an order was looked at", () => {
    const purchase = find("pur_confirmed");
    const looked = { ...purchase, orderCheckedAt: "2026-12-21T18:00:00.000Z" };
    expect(versionOf([looked])).toBe(versionOf([purchase]));
    expect(versionOf({ purchase: looked, audit: null })).not.toBe(versionOf({ purchase, audit: null }));
  });

  it("never calls something ordered that was paid with play money", () => {
    const played = find("pur_played");
    expect(headline(played)).toBe("Bought with play money for $24.44");
    expect(explanation(played)).toContain("The store has no order");
    expect(headline(find("pur_play"))).toBe("Buy this from Quiet Kiln for $24.44?");
    expect(cautionCopy({ code: "PLAY_MONEY" }, "Shop", dayTime).text).toContain("nothing is really bought");
  });

  it("words what the owner should know before paying", () => {
    const similar = { code: "SIMILAR_PURCHASE", purchaseId: "pur_1", agentId: "a", at: "2026-12-20T17:00:00.000Z" } as const;
    expect(cautionCopy({ ...similar, state: "confirmed" }, "Shop", dayTime).text).toMatch(/^You already bought this item here/);
    expect(cautionCopy({ ...similar, state: "confirmed" }, "Shop", dayTime, true).text).toMatch(/^You already tried this item with play money/);
    expect(cautionCopy({ ...similar, state: "handed_off" }, "Shop", dayTime)).toMatchObject({ text: expect.stringMatching(/^You may already have paid/), purchaseId: "pur_1" });
    expect(cautionCopy({ code: "MERCHANT_CANCELS_ORDERS", cancelled: 2, orders: 5 }, "Shop", dayTime).text).toBe("Shop cancelled 2 of the last 5 orders that BrowserNet placed there, after confirming them.");
    expect(cautionCopy({ code: "SECONDHAND" }, "Shop", dayTime).text).toBe("Shop sells this item as used.");
    expect(cautionCopy({ ...similar, state: "draft" }, "Shop", dayTime).text).toMatch(/^Another purchase of this item here was already under way/);
    expect(cautionCopy({ code: "MERCHANT_ASKS_MORE" }, "Shop", dayTime).text).toMatch(/total there can still change/);
    expect(cautionCopy({ code: "MERCHANT_CANCELS_ORDERS", cancelled: 1, orders: 1 }, "Shop", dayTime).text).toBe("Shop cancelled the only order that BrowserNet placed there, after confirming it.");
  });
});

describe("what the owner is told", () => {
  it("names the merchant and the exact total", () => {
    expect(headline(find("pur_waiting"))).toBe("Pay Sandbox Store $50.36?");
    expect(headline(find("pur_unknown"))).toBe("Payment may have gone through");
  });

  it("never says that BrowserNet pays where the owner does", () => {
    expect(headline(find("pur_store"))).toBe("Buy this from Quiet Kiln for $24.44?");
    expect(headline(find("pur_topay"))).toBe("Ready for you to pay");
    for (const state of ["awaiting_approval", "approved", "paying", "confirmed"] as const) {
      expect(stateSentence({ state, payer: "owner" })).not.toBe(stateSentence({ state, payer: "browsernet" }));
      expect(headline({ ...find("pur_store"), state })).not.toMatch(/^Pay/);
      expect(stateSentence({ state, payer: "owner" })).not.toMatch(/get(?:ting)? a card|BrowserNet pays/);
    }
    expect(paymentFact(find("pur_topay"))).toMatch(/has not seen an order yet/);
    expect(paymentFact(find("pur_store"))).toBe("Nothing was paid.");
    // Approved, but stopped before the owner got the payment page.
    expect(paymentFact({ ...find("pur_topay"), state: "failed", handoff: null, payableSince: null })).toBe("Nothing was paid.");
    expect(paymentFact(find("pur_calledoff"))).toContain("If you did pay at the store, ask them");
  });

  it("does not say that nothing was bought when the owner may have paid", () => {
    expect(headline(find("pur_abandoned"))).toBe("Nothing was bought");
    expect(headline(find("pur_calledoff"))).toBe("This purchase was closed");
    expect(stateSentence(find("pur_calledoff"))).toMatch(/knows of no order/);
    expect(headline(find("pur_over"))).toBe("Did you pay for this?");
    expect(explanation(find("pur_over"))).toMatch(/has not found an order/);
    expect(explanation(find("pur_which"))).toMatch(/found orders that could be this purchase/);
    expect(explanation(find("pur_topay"))).toMatch(/has not seen an order yet/);
  });

  it("does not show a catalog's long ID as the item", () => {
    expect(itemSummary({ ...find("pur_store"), quote: null })).toBe("1 × item");
    expect(itemSummary({ ...find("pur_waiting"), quote: null })).toBe("1 × BN-OK");
    expect(itemSummary(find("pur_hold"))).toBe("1 × Speckled bud vase");
  });

  it("never claims that nothing was paid once a payment was submitted", () => {
    for (const purchase of purchases.filter(({ payer }) => payer === "browsernet")) {
      const fact = paymentFact(purchase);
      if (purchase.submittedAt === null) expect(fact).toBe("No payment was submitted.");
      else expect(fact).toMatch(/^A payment was submitted once/);
    }
    expect(paymentFact(find("pur_unknown"))).toContain("Nobody has confirmed");
  });
});

describe("a purchase that waits for the Shop account", () => {
  it("is open and first among the active ones, and is not called finished", () => {
    const purchase = find("pur_hold");
    expect(OPEN_STATES).toContain("on_hold");
    expect(FINISHED_STATES).not.toContain("on_hold");
    expect(inProgress([purchase])).toBe(true);
    expect(headline(purchase)).toBe("Waiting for your Shop account");
    expect(explanation(purchase)).toMatch(/from your Shop account\.$/);
  });

  it("changes the pages that ask for the account once that is connected", () => {
    const list = [find("pur_hold")];
    expect(listVersion(list, STORE_ACCOUNTS.disconnected, [], false)).not.toBe(listVersion(list, STORE_ACCOUNTS.connected, [], false));
    const helpers = { chosen: "agt_1", available: [{ id: "agt_1", name: "Codex", kind: "agent" as const, problem: null, isListening: true, canBeWoken: false, app: null, trouble: null }] };
    expect(textsVersion(TEXTS, STORE_ACCOUNTS.disconnected, helpers)).not.toBe(textsVersion(TEXTS, STORE_ACCOUNTS.connected, helpers));
    expect(textsVersion(TEXTS, null, helpers)).toBe(textsVersion(TEXTS, null, structuredClone(helpers)));
    // The first page says what is left to do before an agent can answer.
    const asleep = { ...helpers, available: helpers.available.map((option) => ({ ...option, isListening: false, app: "claude" as const })) };
    expect([helpers, asleep, { ...asleep, chosen: null }, { ...asleep, available: asleep.available.map((option) => ({ ...option, canBeWoken: true })) }].map(needsWaking)).toEqual([false, true, false, false]);
    expect(listVersion(list, null, [], true)).not.toBe(listVersion(list, null, [], false));
    // The page says when the agent that answers has gone away.
    expect(textsVersion(TEXTS, null, { ...helpers, available: helpers.available.map((option) => ({ ...option, isListening: false })) })).not.toBe(textsVersion(TEXTS, null, helpers));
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

describe("connectionsVersion", () => {
  it("changes with the agents and with the account", () => {
    const base = connectionsVersion(makeAgents(), STORE_ACCOUNTS.connected);
    expect(connectionsVersion(makeAgents(), STORE_ACCOUNTS.connected)).toBe(base);
    expect(connectionsVersion(makeAgents().slice(1), STORE_ACCOUNTS.connected)).not.toBe(base);
    expect(connectionsVersion(makeAgents(), STORE_ACCOUNTS.expired)).not.toBe(base);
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

  it("does not call play money a payment or an order", () => {
    const told = toTimeline(["payment.authorized", "state.submitted", "state.confirmed"].map((type) => event(type)), { isPlay: true }).map(({ text }) => text).join(" ");
    expect(told).toContain("The store has no order.");
    expect(told).not.toMatch(/merchant confirmed|submitted the payment|released the card/);
  });

  it("says who asked for it", () => {
    expect(one("state.draft", {}, "agent")?.text).toBe("The agent asked for this purchase.");
    expect(toTimeline([event("state.draft", {}, "agent")], { isByText: true })[0]?.text).toBe("You asked for this by text.");
    expect(toTimeline([event("state.draft", { from: "on_hold" }, "owner")], { isByText: true })[0]?.text).toBe("You had BrowserNet try again.");
  });

  it("says who called it off", () => {
    expect(one("state.abandoned", {}, "owner")?.text).toBe("You declined the purchase.");
    expect(one("state.abandoned", {}, "agent")?.text).toBe("The agent called the purchase off.");
    expect(toTimeline([event("state.approved", {}, "owner"), event("state.abandoned", {}, "owner")]).at(-1)?.text).toBe("You called the purchase off.");
    expect(one("state.abandoned")?.text).toBe("The purchase was called off.");
    expect(one("state.confirmed", { source: "owner" }, "owner")?.text).toBe("You said which order this is.");
    expect(one("handoff.updated", { reason: "CHECKOUT_OVER" })?.detail).toBe("Did you pay for this?");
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
