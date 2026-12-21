/**
 * Control characters, plus the invisible ones that can hide text or reverse its reading order. A
 * merchant title or an agent's reason must not be able to change how the amount beside it reads.
 */
const DECEPTIVE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** One line of text from a merchant or an agent, safe to put beside BrowserNet's own words. */
export function plainText(value: string, maxLength = 500): string {
  const clean = value.replace(/[\t\n]/g, " ").replace(DECEPTIVE, "").replace(/ {2,}/g, " ").trim();
  const characters = Array.from(clean);
  return characters.length > maxLength ? `${characters.slice(0, maxLength - 1).join("")}…` : clean;
}

export interface SafeLink {
  href: string;
  /** Shown next to the link. International names stay in their xn-- form, so lookalikes are visible. */
  host: string;
}

/** Null for anything that is not a plain web address, including `javascript:` and `user@host` addresses. */
export function safeLink(value: string | null | undefined): SafeLink | null {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  return { href: url.href, host: url.host };
}
