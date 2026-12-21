import { FAILURE_CODES, HANDOFF_REASONS, PURCHASE_STATES, SERVICE_ERROR_CODES } from "@browsernet/contracts";
import { describe, expect, it } from "vitest";
import { DECISION_ERROR_COPY, FAILURE_COPY, HANDOFF_COPY, STATE_COPY } from "../lib/copy.ts";
import { STATE_EVENT_COPY } from "../lib/timeline.ts";

/** The type-check already demands an entry per code. This checks that each entry really says something. */
describe("plain words for every code", () => {
  const isSentence = (text: string) => {
    expect(text).toMatch(/^[A-Z][^_]{10,}[.]$/);
    expect(text).not.toMatch(/[A-Z]{2,}_[A-Z]/);
  };

  it.each(PURCHASE_STATES)("state %s", (state) => {
    expect(STATE_COPY[state].label).toMatch(/^[A-Z][a-z ]+/);
    isSentence(STATE_COPY[state].sentence);
    isSentence(STATE_EVENT_COPY[state]);
  });

  it.each(FAILURE_CODES)("failure %s", (code) => {
    const { title, sentence, next } = FAILURE_COPY[code];
    expect(title).toMatch(/^[A-Z]/);
    isSentence(sentence);
    isSentence(next);
  });

  it("gives every failure its own title", () => {
    expect(new Set(FAILURE_CODES.map((code) => FAILURE_COPY[code].title)).size).toBe(FAILURE_CODES.length);
  });

  it.each(HANDOFF_REASONS)("handoff %s", (reason) => {
    isSentence(HANDOFF_COPY[reason].sentence);
    isSentence(HANDOFF_COPY[reason].next);
  });

  it.each(SERVICE_ERROR_CODES)("decision error %s", (code) => {
    isSentence(DECISION_ERROR_COPY[code]);
  });

  it("says the three things that matter when the outcome is unknown", () => {
    const { title, sentence, next } = HANDOFF_COPY.OUTCOME_UNKNOWN;
    expect(title).toBe("Payment may have gone through");
    expect(sentence).toContain("will not retry");
    expect(next).toMatch(/^Check with the merchant first/);
  });
});
