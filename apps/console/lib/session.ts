import { PhoneSignInIdSchema, Secret, SessionTokenSchema } from "@browsernet/contracts";
import { publicUrl } from "./request-guard.ts";

/** For browsers whose owner signed in with their phone. */
export const SESSION_COOKIE = "browsernet_session";
/** Between asking for a code and entering it. */
export const SIGN_IN_COOKIE = "browsernet_sign_in";
export const SIGN_IN_PATH = "/sign-in";
/** How the proxy tells a page its own address. Whatever a browser sends under this name is replaced. */
export const PATH_HEADER = "x-browsernet-path";

const MINUTE = 60;
const DAY = 24 * 60 * MINUTE;

/**
 * "lax", because owners also arrive from their agent's app and from Shop. A browser then sends it with a page
 * that they open, and with nothing that another site sends by itself.
 */
const COMMON = { httpOnly: true, sameSite: "lax", secure: publicUrl() !== null } as const;
/** BrowserNet ends sessions itself, and never later than this. */
export const SESSION_COOKIE_SETTINGS = { ...COMMON, path: "/", maxAge: 180 * DAY };
export const SIGN_IN_COOKIE_SETTINGS = { ...COMMON, path: SIGN_IN_PATH, maxAge: 30 * MINUTE };

export function readSession(cookie: string | undefined): Secret | null {
  const token = SessionTokenSchema.safeParse(cookie);
  return token.success ? new Secret(token.data) : null;
}

export function readSignInId(cookie: string | undefined): string | null {
  return PhoneSignInIdSchema.safeParse(cookie).data ?? null;
}

const ANY_ORIGIN = "http://console";

/** The page to go on to after signing in. Only one of the console's own, or a link could send the owner on to somebody else's. */
export function pageAfter(wanted: unknown): string {
  if (typeof wanted !== "string" || !wanted.startsWith("/") || !URL.canParse(wanted, ANY_ORIGIN)) return "/";
  const { origin, pathname, search } = new URL(wanted, ANY_ORIGIN);
  // Browsers take "//name" for another site, and dots can be left out of a path to make one.
  if (origin !== ANY_ORIGIN || pathname.startsWith("//") || pathname === SIGN_IN_PATH || pathname.startsWith(`${SIGN_IN_PATH}/`)) return "/";
  return `${pathname}${search}`;
}

const MAX_INVITATION = 60;

/** What somebody was invited with, from an address or a form. Whether it is any good is for the API to say. */
export const invitationIn = (value: unknown): string => (typeof value === "string" ? value.trim().slice(0, MAX_INVITATION) : "");

/** The address of a page of the sign-in, which knows where to go on to, and what somebody new has to come back with. */
export function signInAddress(path: string, next: unknown, invitation: unknown = ""): string {
  const [page, invited] = [pageAfter(next), invitationIn(invitation)];
  const query = new URLSearchParams({ ...(invited !== "" && { invitation: invited }), ...(page !== "/" && { next: page }) }).toString();
  return query === "" ? path : `${path}?${query}`;
}

const SYSTEMS: [RegExp, string][] = [
  [/iPhone/, "iPhone"],
  [/iPad/, "iPad"],
  [/Android/, "Android"],
  [/CrOS/, "Chromebook"],
  [/Mac OS X|Macintosh/, "Mac"],
  [/Windows/, "Windows"],
  [/Linux/, "Linux"],
];
/** The first that fits. Most browsers also claim to be the ones further down. */
const BROWSERS: [RegExp, string][] = [
  [/Edg(?:e|A|iOS)?\//, "Edge"],
  [/OPR\/|Opera/, "Opera"],
  [/Firefox\/|FxiOS\//, "Firefox"],
  [/Chrome\/|CriOS\//, "Chrome"],
  [/Safari\//, "Safari"],
];

/** "Safari on iPhone", so that the owner can tell their sign-ins apart. Null when the browser does not say. */
/** Programs with an address on the device itself, as agents have, run on computers. */
export const isPhone = (userAgent: string | null): boolean => /\b(?:iPhone|iPod|iPad|Android)\b/.test(userAgent ?? "");

export function describeBrowser(userAgent: string | null): string | null {
  const find = (names: [RegExp, string][]): string | undefined => names.find(([pattern]) => pattern.test(userAgent ?? ""))?.[1];
  const [browser, system] = [find(BROWSERS), find(SYSTEMS)];
  if (browser !== undefined && system !== undefined) return `${browser} on ${system}`;
  return browser ?? system ?? null;
}
