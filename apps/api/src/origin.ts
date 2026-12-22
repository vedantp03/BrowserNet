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

/** Stops DNS rebinding: a page on another name that resolves to 127.0.0.1 still sends its own name as Host. */
export function isLocalHost(request: FastifyRequest): boolean {
  const match = /^([a-z0-9.]+)(?::(\d{1,5}))?$/.exec((request.headers.host ?? "").toLowerCase());
  const name = match?.[1];
  if (name === undefined || hasRepeatedHeader(request, "host")) return false;
  return LOCAL_NAMES.has(name) && Number(match?.[2] ?? 80) === portOf(request);
}

/** Injected requests have no socket port; for them, and for a Host without a port, HTTP's default applies. */
export function portOf(request: FastifyRequest): number {
  return request.raw.socket.localPort ?? 80;
}

/** This server's own address, as the client wrote it. Only for requests that passed `isLocalHost`. */
export function originOf(request: FastifyRequest): string {
  return new URL(`http://${request.headers.host ?? ""}`).origin;
}
