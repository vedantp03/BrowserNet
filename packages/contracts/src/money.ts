import { z } from "zod";

/**
 * ISO 4217 codes whose minor unit is not 1/100. Anything absent here has two decimals. Not taken from Intl,
 * which follows everyday use instead and differs for some of them.
 */
const NO_DECIMALS = ["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"];
const THREE_DECIMALS = ["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"];
const MINOR_DIGITS = new Map([...NO_DECIMALS.map((code) => [code, 0] as const), ...THREE_DECIMALS.map((code) => [code, 3] as const)]);

export const CurrencySchema = z.string().regex(/^[A-Z]{3}$/, "currency must be an ISO 4217 code in upper case");

/** Money is always an integer count of minor units. Floats never enter the system. */
export const MinorUnitsSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export function minorDigits(currency: string): number {
  return MINOR_DIGITS.get(currency) ?? 2;
}

export function formatMoney(amount: number, currency: string): string {
  const digits = minorDigits(currency);
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(amount / 10 ** digits);
}

/**
 * Parses a displayed en-US price such as "$1,204.50" or "USD 12.00" into minor units.
 * Returns null for anything ambiguous, because a guessed total must never reach a policy check.
 */
export function parseDisplayedMoney(text: string, currency: string): number | null {
  const digits = minorDigits(currency);
  const symbol = currency === "USD" ? "(?:US)?\\$" : currency;
  const fraction = digits === 0 ? "" : `(?:\\.(\\d{${digits}}))?`;
  const pattern = new RegExp(`^(?:${symbol}|${currency})?\\s*(\\d{1,3}(?:,\\d{3})+|\\d+)${fraction}(?:\\s*${currency})?$`);
  const match = pattern.exec(text.replace(/\u00a0/g, " ").trim());
  if (!match?.[1]) return null;
  const whole = Number(match[1].replaceAll(",", ""));
  const value = whole * 10 ** digits + (match[2] ? Number(match[2]) : 0);
  return Number.isSafeInteger(value) ? value : null;
}
