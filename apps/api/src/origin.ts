import type { FastifyRequest } from "fastify";

const LOCAL_NAMES = new Set(["localhost", "127.0.0.1"]);

export function hasRepeatedHeader(request: FastifyRequest, name: string): boolean {
  const { rawHeaders } = request.raw;
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === name) count += 1;
  }
  return count > 1;
}

/** Injected requests have no socket port; for them, and for a Host without a port, HTTP's default applies. */
export function portOf(request: FastifyRequest): number {
  return request.raw.socket.localPort ?? 80;
}

/**
 * This server's own address, as the client wrote it, or null when it wrote somebody else's. That stops DNS
 * rebinding: a page on another name that resolves to 127.0.0.1 still sends its own name as Host.
 * `publicUrl` is where a BrowserNet on the internet is found. Its door only lets that name through.
 */
export function originOf(request: FastifyRequest, publicUrl: string | null): string | null {
  const host = (request.headers.host ?? "").toLowerCase();
  if (hasRepeatedHeader(request, "host")) return null;
  if (publicUrl !== null && host.replace(/:443$/, "") === new URL(publicUrl).host) return publicUrl;
  const [, name, port = "80"] = /^([a-z0-9.]+)(?::(\d{1,5}))?$/.exec(host) ?? [];
  if (name === undefined || !LOCAL_NAMES.has(name) || Number(port) !== portOf(request)) return null;
  return new URL(`http://${host}`).origin;
}
