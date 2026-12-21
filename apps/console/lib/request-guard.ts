/** Read-only view of request headers, so the same rules serve the proxy and the server actions. */
export interface HeaderReader {
  get(name: string): string | null;
}

export type GuardResult = { ok: true } | { ok: false; reason: "host" | "origin" };

const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/;

/**
 * A hostile page can point its own domain at 127.0.0.1 (DNS rebinding) and would then count as
 * same-origin. Its requests still carry its own name in Host, so only this machine's names pass.
 */
export function checkHost(headers: HeaderReader): GuardResult {
  return LOCAL_HOST.test(headers.get("host") ?? "") ? { ok: true } : { ok: false, reason: "host" };
}

/**
 * For anything that changes state. Origin must be present and must be this console, including the
 * port, because other local apps share the hostname. X-Forwarded-Host is ignored on purpose.
 */
export function checkSameOrigin(headers: HeaderReader): GuardResult {
  const host = checkHost(headers);
  if (!host.ok) return host;
  if (headers.get("origin") !== `http://${headers.get("host")}`) return { ok: false, reason: "origin" };
  const site = headers.get("sec-fetch-site");
  return site === null || site === "same-origin" ? { ok: true } : { ok: false, reason: "origin" };
}
