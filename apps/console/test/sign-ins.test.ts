import { describe, expect, it } from "vitest";
import { isNewPlace, signInPlaces } from "../lib/sign-ins.ts";

const at = "2026-01-05T10:00:00.000Z";
const program = { returnsTo: "127.0.0.1:52000", local: true, at };
const site = { returnsTo: "agents.example", local: false, at };

describe("where an agent signs in from", () => {
  it("knows a place again, although a program's port changes", () => {
    expect(isNewPlace({ returnsTo: "127.0.0.1:61000", local: true }, { signIns: [program] })).toBe(false);
    expect(isNewPlace({ returnsTo: "agents.example", local: false }, { signIns: [program, site] })).toBe(false);
  });

  it("notices a website that uses the name of a program, of another website or of an agent with a key", () => {
    expect(isNewPlace({ returnsTo: "agents.example", local: false }, { signIns: [program] })).toBe(true);
    expect(isNewPlace({ returnsTo: "agents.example.evil.example", local: false }, { signIns: [site] })).toBe(true);
    expect(isNewPlace({ returnsTo: "127.0.0.1:1", local: true }, { signIns: [site] })).toBe(true);
    expect(isNewPlace(site, { signIns: [] })).toBe(true);
  });

  it("lists each place once, with the whole host", () => {
    const long = `${"a".repeat(60)}.`.repeat(4) + "evil.example";
    expect(signInPlaces({ signIns: [site, program, { ...program, returnsTo: "localhost:1" }, { ...site, returnsTo: long }] })).toEqual(["agents.example", "an app on your own device", long]);
  });
});
