import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * The console holds the owner's token and approves purchases with it, so it has to know who is asking.
 * It uses the browser's own password prompt: a cookie for localhost would go to every other program that
 * listens there. This is apart from the rest of the contracts because browsers have no node:crypto.
 */

/** Browsers do not offer to save a password without a name. The console takes any. */
export const CONSOLE_USER = "owner";
export const CONSOLE_CHALLENGE = 'Basic realm="BrowserNet console", charset="UTF-8"';
/** Where a link that holds the password has to go. That page leads on to the console under its plain address. */
export const CONSOLE_ENTRANCE = "/enter";

/** Without i, l, o and u, which are easily misread. */
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const LENGTH = 20;

/** 100 bits, derived from the owner's token, so that there is no second secret to keep. It does not reveal the token. */
export function consolePassword(ownerToken: string): string {
  const digest = createHmac("sha256", ownerToken).update("browsernet console password").digest();
  const characters = Array.from(digest.subarray(0, LENGTH), (byte) => ALPHABET.charAt(byte % ALPHABET.length));
  return characters.join("").replace(/.{4}(?=.)/g, "$&-");
}

/** As typed by a person: capitals, spaces, missing dashes and the letters that look like digits are all fine. */
const readable = (typed: string): string => typed.toLowerCase().replace(/[^0-9a-z]/g, "").replaceAll("o", "0").replace(/[il]/g, "1");

/** Whether an Authorization header carries the console's password. */
export function isConsoleLogin(authorization: string | null, ownerToken: string): boolean {
  const [, encoded] = /^Basic ([A-Za-z0-9+/]{1,1000}={0,2})$/i.exec(authorization ?? "") ?? [];
  if (encoded === undefined) return false;
  const login = Buffer.from(encoded, "base64").toString("utf8");
  const digest = (text: string): Buffer => createHash("sha256").update(readable(text)).digest();
  return timingSafeEqual(digest(login.slice(login.indexOf(":") + 1)), digest(consolePassword(ownerToken)));
}

/** The console's address with the password in it. For a file that only the owner can read, never for a log or a command line. */
export function consoleEntrance(consoleUrl: string, ownerToken: string): string {
  const url = new URL(CONSOLE_ENTRANCE, consoleUrl);
  url.username = CONSOLE_USER;
  url.password = consolePassword(ownerToken);
  return url.href;
}
