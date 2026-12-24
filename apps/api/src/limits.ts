export interface Limit {
  /** What somebody can do in one go after a while of nothing. */
  atOnce: number;
  /** What comes back. */
  perMinute: number;
}

export interface Limits<Kind extends string> {
  /** Counts one, or gives the seconds until the next one is allowed. */
  take(kind: Kind, who: string): number | null;
}

const MINUTE_MS = 60_000;
/** Of all kinds together. When there are more, whoever was here longest ago is forgotten, and starts afresh. */
const MAX_COUNTED = 50_000;

/** Counts in memory how much somebody does. A restart sets it back. */
export function createLimits<Kind extends string>(limits: Record<Kind, Limit>, clock: () => number = Date.now, maxCounted = MAX_COUNTED): Limits<Kind> {
  const left = new Map<string, { amount: number; at: number }>();
  return {
    take(kind, who) {
      const { atOnce, perMinute } = limits[kind];
      const key = `${kind} ${who}`;
      const known = left.get(key);
      const now = clock();
      const amount = known === undefined ? atOnce : Math.min(atOnce, known.amount + (Math.max(0, now - known.at) / MINUTE_MS) * perMinute);
      // To the end, so that the first one is whoever was here longest ago.
      left.delete(key);
      left.set(key, { amount: amount >= 1 ? amount - 1 : amount, at: now });
      const [oldest] = left.keys();
      if (oldest !== undefined && left.size > maxCounted) left.delete(oldest);
      return amount >= 1 ? null : Math.ceil(((1 - amount) / perMinute) * 60);
    },
  };
}
