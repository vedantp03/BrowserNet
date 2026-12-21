import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { findCards, redactCards, redactDeep } from "../src/cards.ts";

describe("findCards", () => {
  it.each([
    ["alone", '{"note":"4000009990001984"}'],
    ["in card groups", "4000 0099 9000 1984"],
    ["with dashes", "4000-0099-9000-1984"],
    ["inside a longer token", "tok4000009990001984abc"],
    ["as a JSON number", '{"n":4000009990001984}'],
    ["another network", "378282246310005"],
    ["another network in groups", "3782 822463 10005"],
    ["another test card", "card: 5555555555554444."],
  ])("finds a card %s", (_how, text) => {
    const found = findCards(text);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^card number ending in \d{4}$/);
    expect(findCards(redactCards(text))).toEqual([]);
  });

  it("ignores hashes, UUIDs, dates, rates and numbers that fail the Luhn check", () => {
    const hashes = Array.from({ length: 5000 }, (_, index) => createHash("sha256").update(String(index)).digest("hex"));
    const ids = Array.from({ length: 5000 }, () => randomUUID());
    const rates = Array.from({ length: 999 }, (_, index) => (index + 1) / 1000 / 7);
    const text = JSON.stringify({ hashes, ids, rates, at: new Date().toISOString(), number: "4000009990001985", phone: "+1 415 555 0100" });
    expect(findCards(text)).toEqual([]);
  });

  it("redacts strings at any depth and leaves numbers alone", () => {
    expect(redactDeep({ a: ["x 4242424242424242"], rate: 0.8333333333333334, none: null })).toEqual({ a: ["x [card number]"], rate: 0.8333333333333334, none: null });
  });
});
