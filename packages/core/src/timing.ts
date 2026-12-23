export interface Timing {
  quoteTtlMs: number;
  approvalTtlMs: number;
  /** Budget for one route's quote, and the upper limit for one inspection. */
  quoteTimeoutMs: number;
  /** How long a purchase waits for the owner to see to their account. */
  holdTtlMs: number;
  executeTimeoutMs: number;
  walletPollMs: number;
  walletTimeoutMs: number;
  reconcileInitialMs: number;
  reconcileMaxMs: number;
  reconcileDeadlineMs: number;
  /** How often a fresh order is looked at. Looks get rarer as it ages, down to one every `orderWatchMaxIntervalMs`. */
  orderWatchIntervalMs: number;
  orderWatchMaxIntervalMs: number;
  orderWatchForMs: number;
  /** How long an order may take to show up after the page where the owner could pay is gone. */
  closedCheckoutGraceMs: number;
}

export const DEFAULT_TIMING: Timing = {
  quoteTtlMs: 15 * 60_000,
  // Long enough for an owner who also has to approve on their phone. The checkout is compared with the exact approval in any case.
  approvalTtlMs: 30 * 60_000,
  quoteTimeoutMs: 60_000,
  holdTtlMs: 24 * 60 * 60_000,
  executeTimeoutMs: 120_000,
  walletPollMs: 1_000,
  // Link keeps a request open for 30 minutes. This ends just before that and before the approval does.
  walletTimeoutMs: 28 * 60_000,
  reconcileInitialMs: 500,
  reconcileMaxMs: 5_000,
  reconcileDeadlineMs: 60_000,
  orderWatchIntervalMs: 2_000,
  orderWatchMaxIntervalMs: 60 * 60_000,
  // Merchants cancel days after they confirm: a fraud review, stock that was never there.
  orderWatchForMs: 30 * 24 * 60 * 60_000,
  closedCheckoutGraceMs: 24 * 60 * 60_000,
};

export function resolveTiming(overrides: Partial<Timing> = {}): Timing {
  const given = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
  const timing = { ...DEFAULT_TIMING, ...given };
  for (const [name, value] of Object.entries(timing)) {
    if (!Number.isFinite(value) || value <= 0) throw new RangeError(`timing.${name} must be a positive number of milliseconds`);
  }
  return timing;
}
