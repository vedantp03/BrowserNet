import { replaceUnseen } from "@browsernet/contracts";

/** One line of visible text. Core cleans everything again before it stores it. */
export function plain(text: string, maxLength: number): string {
  const spaced = text.replace(/\p{Cs}+/gu, "").replace(/[\p{Cc}\p{Zl}\p{Zp}\u2800]+/gu, " ");
  const line = replaceUnseen(spaced, "").replace(/\s+/g, " ").trim();
  if (line.length <= maxLength) return line;
  // A cut through the middle of an emoji would leave half of it behind.
  return `${line.slice(0, maxLength - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

/** The named entities that turn up in shop texts. Any other one stays as it is written. */
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", shy: "",
  hellip: "…", mdash: "\u2014", ndash: "\u2013", lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“", rdquo: "”", bdquo: "„", laquo: "«", raquo: "»",
  bull: "•", middot: "·", times: "×", deg: "°", plusmn: "±", micro: "µ", frac12: "½", frac14: "¼", frac34: "¾", sup2: "²", sup3: "³",
  copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", yen: "¥", cent: "¢",
  aacute: "á", agrave: "à", acirc: "â", atilde: "ã", auml: "ä", aring: "å", aelig: "æ", ccedil: "ç", eacute: "é", egrave: "è", ecirc: "ê", euml: "ë",
  iacute: "í", igrave: "ì", icirc: "î", iuml: "ï", ntilde: "ñ", oacute: "ó", ograve: "ò", ocirc: "ô", otilde: "õ", ouml: "ö", oslash: "ø",
  uacute: "ú", ugrave: "ù", ucirc: "û", uuml: "ü", szlig: "ß",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}\d{0,2}));/gi, (whole, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name === undefined) {
      const code = decimal === undefined ? Number.parseInt(hex ?? "", 16) : Number(decimal);
      return code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    }
    const known = ENTITIES[name.toLowerCase()];
    if (known === undefined) return whole;
    return /^[A-Z][a-z]+$/.test(name) ? known.toUpperCase() : known;
  });
}

/** Many times what is kept of a description. */
const MAX_HTML = 50_000;

/** Descriptions called "plain" are HTML. */
export function htmlToText(html: string): string {
  // An unclosed style or script would otherwise spill its code into the text. Any store writes these, so no
  // pattern may look through the rest of the text again for every "<".
  const visible = html.slice(0, MAX_HTML).replace(/<(script|style)\b[^]*?(?:<\/\1\s*>|$)/gi, " ").replace(/<!--[^]*?(?:-->|$)/g, " ").replace(/<[^<>]*>/g, " ");
  return decodeEntities(visible);
}

/** An https address, or null. `withoutTracking` drops what only tells the store where a visitor came from. */
export function webUrl(raw: string | null | undefined, withoutTracking = false): string | null {
  if (raw == null || raw.length > 2_000 || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  if (withoutTracking) for (const name of [...url.searchParams.keys()]) if (name.startsWith("utm_") || name.startsWith("_")) url.searchParams.delete(name);
  return url.href;
}
