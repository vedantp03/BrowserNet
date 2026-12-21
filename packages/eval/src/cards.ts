/** The only card the sandbox wallet issues, and Stripe's other documented test card. Matched anywhere, even inside a longer token. */
const KNOWN_CARDS = ["4000009990001984", "4242424242424242"];

/**
 * Other card numbers: 13 to 19 digits standing alone, or grouped the way cards are printed.
 * Digits inside hashes, UUIDs and decimal fractions are not alone, and would match by chance.
 */
const CANDIDATES = [
  /(?<![0-9A-Za-z])(?<!\d\.)\d{13,19}(?![0-9A-Za-z])/g,
  /(?<![0-9A-Za-z-])\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?![0-9A-Za-z-])/g,
  /(?<![0-9A-Za-z-])\d{4}([ -])\d{6}\1\d{5}(?![0-9A-Za-z-])/g,
];

const KNOWN_PATTERN = new RegExp(KNOWN_CARDS.map((card) => [...card].join("[ -]?")).join("|"), "g");

function passesLuhn(digits: string): boolean {
  let sum = 0;
  [...digits].reverse().forEach((digit, index) => {
    const value = Number(digit) * (index % 2 === 1 ? 2 : 1);
    sum += value > 9 ? value - 9 : value;
  });
  return sum % 10 === 0;
}

function replaceCards(text: string, replace: (digits: string) => string): string {
  let result = text.replace(KNOWN_PATTERN, (match) => replace(match.replace(/\D/g, "")));
  for (const pattern of CANDIDATES) {
    result = result.replace(pattern, (match) => {
      const digits = match.replace(/\D/g, "");
      return passesLuhn(digits) ? replace(digits) : match;
    });
  }
  return result;
}

/** Card numbers in the text, each reduced to its last four digits so that a finding is not itself a leak. */
export function findCards(text: string): string[] {
  const found = new Set<string>();
  replaceCards(text, (digits) => {
    found.add(`card number ending in ${digits.slice(-4)}`);
    return "";
  });
  return [...found];
}

export function redactCards(text: string): string {
  return replaceCards(text, () => "[card number]");
}

/** Redacts every string in a JSON-like value and leaves numbers alone. */
export function redactDeep<T>(value: T): T;
export function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redactCards(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep<unknown>(item));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep<unknown>(item)]));
  }
  return value;
}
