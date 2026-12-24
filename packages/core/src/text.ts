import { replaceUnseen } from "@browsernet/contracts";

/** A digit run: at least 13 digits with at most three spaces or dashes between neighbours. */
const DIGIT_RUN = /\d(?:[\s\-\u2010-\u2015\u2212]{0,3}\d){12,}/g;
const UUID = /(?<![0-9a-z])[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?![0-9a-z])/gi;
/** Hashes and random hex IDs. They need two letters, so a card number with one stray letter is still scanned. */
const HEX_ID = /(?<![0-9a-z])(?=(?:\d*[a-f]){2})[0-9a-f]{16,}(?![0-9a-z])/gi;
/**
 * Shopify's own IDs, of which one in ten passes the Luhn check. Only where nothing but an ID can stand,
 * and only up to 14 digits, so that no Visa, Mastercard or Amex number fits.
 */
const SHOPIFY_ID = /(?<=\bgid:\/\/shopify\/[A-Za-z]{1,40}\/|[?&]variant=)\d{1,14}(?![\s\-\u2010-\u2015\u2212]{0,3}\d)/g;
/** Epoch milliseconds, microseconds or nanoseconds from 2001 to 2033. No card of 13, 16 or 19 digits starts with 1. */
const EPOCH = /^1(?:\d{12}|\d{15}|\d{18})$/;
/**
 * The card that the sandbox and Link's test mode issue fails the Luhn check, so a Luhn scan alone
 * would miss the one card this system really handles. It is matched even when glued to other digits.
 */
const TEST_CARDS = ["4000009990001984", "4242424242424242"];

const REMOVED = "[removed]";

export class CardDataError extends Error {
  constructor(where: string) {
    super(`Refused to store ${where}: it contains something that looks like a card number`);
    this.name = "CardDataError";
  }
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const digit = Number(digits[digits.length - 1 - i]);
    const doubled = digit * 2;
    sum += i % 2 === 0 ? digit : doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
}

interface Span {
  start: number;
  end: number;
  digits: string;
}

/**
 * Known test cards, and every stretch of whole digit groups that adds up to 13 to 19 digits and passes
 * the Luhn check.
 * Groups are tried in every combination, because "4000 0099 9000 1984 12/30" is one run of 18 digits
 * and only its first four groups are the card.
 */
function cardSpans(text: string): Span[] {
  const blank = (match: string): string => "x".repeat(match.length);
  const scanned = text.replace(UUID, blank).replace(HEX_ID, blank).replace(SHOPIFY_ID, blank);
  const spans: Span[] = [];
  for (const run of scanned.matchAll(DIGIT_RUN)) {
    const compact = run[0].replace(/\D/g, "");
    const known = TEST_CARDS.find((card) => compact.includes(card));
    if (known !== undefined) {
      spans.push({ start: run.index, end: run.index + run[0].length, digits: known });
      continue;
    }
    const groups = [...run[0].matchAll(/\d+/g)].map((group) => ({ start: run.index + group.index, digits: group[0] }));
    groups.forEach((first, i) => {
      let digits = "";
      for (const [offset, group] of groups.slice(i).entries()) {
        digits += group.digits;
        if (digits.length > 19) break;
        if (digits.length < 13 || !passesLuhn(digits)) continue;
        if (offset === 0 && EPOCH.test(digits)) continue;
        spans.push({ start: first.start, end: group.start + group.digits.length, digits });
      }
    });
  }
  return spans;
}

export function hasCardNumber(text: string): boolean {
  return cardSpans(text).length > 0;
}

/** Stands in for the last four digits when BrowserNet has no card for the purchase, so that no long number can be one. */
export const NO_CARD = "no card";

/** Whether the text holds a card number ending in `last4`, or any card number when `last4` is unknown. */
export function hasThisCard(text: string, last4: string | null): boolean {
  return cardSpans(text).some((span) => last4 === null || span.digits.endsWith(last4));
}

export function maskCardNumbers(text: string): string {
  let masked = "";
  let position = 0;
  for (const span of cardSpans(text)) {
    if (span.end <= position) continue;
    masked += text.slice(position, Math.max(position, span.start)) + REMOVED;
    position = span.end;
  }
  return masked + text.slice(position);
}

/** Throws CardDataError when any string, number or key inside a JSON value looks like a card number. */
export function assertNoCardNumbers(value: unknown, where: string): void {
  if (typeof value === "string" || typeof value === "number") {
    if (hasCardNumber(String(value))) throw new CardDataError(where);
  } else if (Array.isArray(value)) {
    for (const item of value) assertNoCardNumbers(item, where);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (hasCardNumber(key)) throw new CardDataError(where);
      assertNoCardNumbers(item, where);
    }
  }
}

/** Control characters become spaces; what nobody sees (bidi overrides, zero-width, tags) and lone surrogates go. */
export function plainText(text: string): string {
  const spaced = text.replace(/\p{Cs}+/gu, "").replace(/[\p{Cc}\p{Zl}\p{Zp}\u2800]+/gu, " ");
  return replaceUnseen(spaced, "").replace(/\s+/g, " ").trim();
}

/** Makes text written by a merchant, an agent or an adapter safe to store and to show as plain text. */
export function cleanText(text: string, maxLength: number): string {
  // Bounded first so that a huge page cannot cost much, with room for the characters that go away.
  const cleaned = maskCardNumbers(plainText(text.slice(0, maxLength * 4 + 1_000)));
  if (cleaned.length <= maxLength) return cleaned;
  // Masked again, because the cut can turn a long harmless digit run into one that looks like a card.
  return `${maskCardNumbers(cleaned.slice(0, maxLength - 1).replace(/\p{Cs}$/u, ""))}…`;
}

/** Like `cleanText` for text whose line breaks and markdown matter. Null when it does not fit, because a cut would change its meaning. */
export function cleanMarkdown(text: string, maxLength: number): string | null {
  if (text.length > maxLength * 2) return null;
  const cleaned = maskCardNumbers(
    text
      .replace(/\p{Cs}+/gu, "")
      .replace(/\r\n?|[\u2028\u2029]/g, "\n")
      .replace(/[^\S\n]|\u2800/g, " ")
      .split("\n")
      .map((line) => replaceUnseen(line, ""))
      .join("\n"),
  ).trim();
  return cleaned === "" || cleaned.length > maxLength ? null : cleaned;
}

/** An http(s) URL without embedded credentials, or null. Anything else could run script when the console links to it. */
export function cleanUrl(text: string, last4: string | null): string | null {
  if (text.length > 2_000 || !URL.canParse(text)) return null;
  const url = new URL(text);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  return hasThisCard(decodeLoosely(url.href), last4) ? null : url.href;
}

function decodeLoosely(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** What may be recorded about an unexpected error. Once a card was revealed, its message may quote the card. */
export function describeError(error: unknown, cardRevealed: boolean): Record<string, string> {
  if (!(error instanceof Error)) return { error: "non-error value thrown" };
  const name = cleanText(error.name, 60) || "Error";
  return cardRevealed ? { error: name, detail: "withheld because the card had been revealed" } : { error: name, detail: cleanText(error.message, 300) };
}
