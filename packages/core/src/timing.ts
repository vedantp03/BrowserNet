export interface Timing {
  quoteTtlMs: number;
  approvalTtlMs: number;
  /** Budget for one route's quote, and the upper limit for one inspection. */
  quoteTimeoutMs: number;
  executeTimeoutMs: number;
  walletPollMs: number;
  walletTimeoutMs: number;
  reconcileInitialMs: number;
  reconcileMaxMs: number;
  reconcileDeadlineMs: number;
  orderWatchIntervalMs: number;
  orderWatchForMs: number;
}

export const DEFAULT_TIMING: Timing = {
  quoteTtlMs: 15 * 60_000,
  approvalTtlMs: 10 * 60_000,
  quoteTimeoutMs: 60_000,
  executeTimeoutMs: 120_000,
  walletPollMs: 1_000,
  walletTimeoutMs: 5 * 60_000,
  reconcileInitialMs: 500,
  reconcileMaxMs: 5_000,
  reconcileDeadlineMs: 60_000,
  orderWatchIntervalMs: 2_000,
  orderWatchForMs: 10 * 60_000,
};

export function resolveTiming(overrides: Partial<Timing> = {}): Timing {
  const given = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
  const timing = { ...DEFAULT_TIMING, ...given };
  for (const [name, value] of Object.entries(timing)) {
    if (!Number.isFinite(value) || value <= 0) throw new RangeError(`timing.${name} must be a positive number of milliseconds`);
  }
  return timing;
}
