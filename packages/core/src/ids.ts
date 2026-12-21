import { randomBytes } from "node:crypto";

const LETTERS = "abcdefghjkmnpqrs";

/** 96 random bits written with letters only, so that an ID can never be mistaken for a card number. */
function letters(): string {
  return [...randomBytes(12)].map((byte) => `${LETTERS.charAt(byte >> 4)}${LETTERS.charAt(byte & 15)}`).join("");
}

export function newPurchaseId(): string {
  return `pur_${letters()}`;
}

export function newApprovalId(): string {
  return `apr_${letters()}`;
}
