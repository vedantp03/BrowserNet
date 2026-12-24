import { replaceUnseen } from "@browsernet/contracts";

/**
 * One line of text from a merchant or an agent, safe to put beside BrowserNet's own words. A title or a
 * reason must not be able to change how the amount beside it reads.
 */
export function plainText(value: string, maxLength = 500): string {
  const clean = replaceUnseen(value.replace(/[\t\n\u2800]/g, " "), "").replace(/ {2,}/g, " ").trim();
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
