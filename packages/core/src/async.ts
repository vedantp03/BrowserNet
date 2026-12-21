const MAX_TIMER_MS = 2 ** 31 - 1;

/** Resolves after `ms`, or as soon as the signal aborts. Never rejects. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, Math.min(Math.max(ms, 0), MAX_TIMER_MS));
    signal?.addEventListener("abort", done, { once: true });
  });
}

export type Settled<T> = { kind: "value"; value: T } | { kind: "threw"; error: unknown };

export interface BoundedRun<T> {
  /** Null when the call was still running after the abort and the grace period. */
  settled: Settled<T> | null;
  /** Why the call was aborted, or null when it finished on its own. */
  aborted: "timeout" | "stopped" | null;
  /** The call's real end, which can come long after `runBounded` gave up on it. */
  eventually: Promise<Settled<T>>;
}

export interface Bounds {
  timeoutMs: number;
  /** How long an aborted call may take to wind down before it is left behind. */
  graceMs: number;
  stop: AbortSignal;
  /** Extra time the call gets after `stop`, asked at the moment of the stop. */
  stopDelayMs?: () => number;
}

/** Runs adapter code that may hang or ignore its signal, and always comes back. */
export async function runBounded<T>(call: (signal: AbortSignal) => Promise<T>, bounds: Bounds): Promise<BoundedRun<T>> {
  const controller = new AbortController();
  const timers = new Set<NodeJS.Timeout>();
  const later = (ms: number, fn: () => void): void => void timers.add(setTimeout(fn, Math.min(ms, MAX_TIMER_MS)));

  let aborted: "timeout" | "stopped" | null = null;
  const gaveUp = new Promise<null>((resolve) => {
    controller.signal.addEventListener("abort", () => later(bounds.graceMs, () => resolve(null)), { once: true });
  });
  const abort = (reason: "timeout" | "stopped"): void => {
    if (aborted !== null) return;
    aborted = reason;
    controller.abort(new Error(reason === "timeout" ? "The time budget for this step ran out" : "BrowserNet is stopping this step"));
  };
  const onStop = (): void => {
    const delay = bounds.stopDelayMs?.() ?? 0;
    if (delay > 0) later(delay, () => abort("stopped"));
    else abort("stopped");
  };

  later(bounds.timeoutMs, () => abort("timeout"));
  if (bounds.stop.aborted) onStop();
  else bounds.stop.addEventListener("abort", onStop, { once: true });

  const eventually: Promise<Settled<T>> = (async () => call(controller.signal))().then(
    (value) => ({ kind: "value", value }),
    (error: unknown) => ({ kind: "threw", error }),
  );
  const settled = await Promise.race([eventually, gaveUp]);

  bounds.stop.removeEventListener("abort", onStop);
  for (const timer of timers) clearTimeout(timer);
  return { settled, aborted, eventually };
}
