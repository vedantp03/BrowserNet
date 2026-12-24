export interface WholeAnswer {
  status: number;
  ok: boolean;
  headers: Headers;
  body: Buffer;
}

export interface WholeAnswerOptions extends Omit<RequestInit, "signal"> {
  /** For everything, from the connection to the last byte. */
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  maxBytes?: number;
}

/**
 * Sends a request and reads its whole answer in time. Node's `fetch` can forget its signal once the headers
 * are there, so a body that trickles in would otherwise be waited for without an end.
 */
export async function fetchWhole(url: string | URL, { timeoutMs, signal, maxBytes = Number.POSITIVE_INFINITY, ...init }: WholeAnswerOptions, send: typeof fetch = fetch): Promise<WholeAnswer> {
  signal?.throwIfAborted();
  // Of its own, because the timer holds on to it. Nothing holds on to what AbortSignal.timeout makes.
  const limit = new AbortController();
  const follow = (): void => limit.abort(signal?.reason);
  const timer = setTimeout(() => limit.abort(new Error("The answer took too long")), timeoutMs);
  signal?.addEventListener("abort", follow, { once: true });
  try {
    const { status, ok, headers, body } = await send(url, { ...init, signal: limit.signal });
    const reader = body?.getReader();
    const stop = (): void => void reader?.cancel().catch(() => undefined);
    limit.signal.addEventListener("abort", stop, { once: true });
    if (limit.signal.aborted) stop();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (let part = await reader?.read(); part !== undefined && !part.done; part = await reader?.read()) {
      size += part.value.byteLength;
      if (size > maxBytes) {
        stop();
        throw new Error("The answer is too large");
      }
      parts.push(part.value);
    }
    limit.signal.throwIfAborted();
    return { status, ok, headers, body: Buffer.concat(parts) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", follow);
  }
}
