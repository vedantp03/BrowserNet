import { parseDisplayedMoney, replaceUnseen } from "@browsernet/contracts";

const DIGIT_RUN = /\d(?:[ .-]?\d){12,}/g;

export function hasLongNumber(text: string): boolean {
  return text.search(DIGIT_RUN) !== -1;
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const digit = Number(digits[digits.length - 1 - i]);
    const doubled = i % 2 === 1 ? digit * 2 : digit;
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
}

function holdsCardNumber(run: string): boolean {
  const digits = run.replace(/\D/g, "");
  for (let length = 13; length <= 19; length++) {
    for (let start = 0; start + length <= digits.length; start++) {
      if (passesLuhn(digits.slice(start, start + length))) return true;
    }
  }
  return false;
}

/** For identifiers, where a long number can be genuine. Core refuses to store what this finds. */
export function mentionsCardNumber(text: string): boolean {
  return (text.match(DIGIT_RUN) ?? []).some(holdsCardNumber);
}

/**
 * Makes merchant text safe to keep. Control and invisible format characters go, including the ones that
 * reorder text. A page can echo what was typed into it, so every digit run as long as a card number goes
 * as well. A checksum would not do here: the sandbox's own test card fails it.
 */
export function cleanText(text: string, maxLength: number): string {
  const plain = replaceUnseen(text.replace(/[\p{Cs}\p{Co}\p{Cn}]+/gu, " "), " ").replace(/\s+/g, " ").trim();
  const safe = plain.replace(DIGIT_RUN, "[redacted]");
  let kept = "";
  for (const character of safe) {
    if (kept.length + character.length > maxLength) break;
    kept += character;
  }
  return kept.trim();
}

/** An origin that a page chose is page content too: a script could spell a card number in a host name. */
export function safeOrigin(origin: string): string {
  const host = URL.canParse(origin) ? new URL(origin).hostname : origin;
  return /\d{13}/.test(host.replace(/[^a-z0-9]/gi, "")) ? "https://redacted.invalid" : origin;
}

export function sameText(a: string, b: string): boolean {
  const normal = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
  return normal(a) === normal(b);
}

/** The one price inside a longer label such as "Standard, 5 days ($5.00)". Null when there is none, or several. */
export function priceInLabel(text: string, currency: string): number | null {
  const symbol = currency === "USD" ? "(?:US)?\\$|USD" : currency;
  const amounts = text.match(new RegExp(`(?:${symbol})\\s*\\d[\\d.,]*|\\d[\\d.,]*\\s*${currency}`, "g")) ?? [];
  const [only, ...others] = amounts;
  if (only === undefined || others.length > 0) return null;
  return parseDisplayedMoney(only.replace(/[.,]+$/, ""), currency);
}
