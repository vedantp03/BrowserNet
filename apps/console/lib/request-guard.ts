/** Read-only view of request headers, so the same rules serve the proxy and the server actions. */
export interface HeaderReader {
  get(name: string): string | null;
}

export type GuardResult = { ok: true } | { ok: false; reason: "host" | "origin" };

const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/;

/** Where people find a console that is on the internet. Whoever starts it says so. */
export const publicUrl = (): string | null => process.env.BROWSERNET_PUBLIC_URL || null;

/**
 * This console's own address, or null when the request names another one. A hostile page can point its own
 * domain at 127.0.0.1 (DNS rebinding) and would then count as same-origin. Its requests still carry its own
 * name in Host, so only this machine's names pass, and the public one.
 */
export function ownOrigin(headers: HeaderReader, known: string | null = publicUrl()): string | null {
  const host = headers.get("host") ?? "";
  if (known !== null && host.toLowerCase().replace(/:443$/, "") === new URL(known).host) return known;
  return LOCAL_HOST.test(host) ? `http://${host}` : null;
}

export function checkHost(headers: HeaderReader, known?: string | null): GuardResult {
  return ownOrigin(headers, known) === null ? { ok: false, reason: "host" } : { ok: true };
}

/**
 * For anything that changes state. Origin must be present and must be this console, including the
 * port, because other local apps share the hostname. X-Forwarded-Host is ignored on purpose.
 */
export function checkSameOrigin(headers: HeaderReader, known?: string | null): GuardResult {
  const own = ownOrigin(headers, known);
  if (own === null) return { ok: false, reason: "host" };
  if (headers.get("origin") !== own) return { ok: false, reason: "origin" };
  const site = headers.get("sec-fetch-site");
  return site === null || site === "same-origin" ? { ok: true } : { ok: false, reason: "origin" };
}
