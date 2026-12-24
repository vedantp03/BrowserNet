"use client";

import { useEffect, useState } from "react";

/** More than a page takes to load. Up to this, what looks like a wrong clock may only be a slow connection. */
const TOLERANCE_MS = 20_000;
/** How far this computer's clock is behind the server's. Measured once, because a page that comes back later still has its old `now`. */
let behind: number | null = null;

/** Milliseconds until `expiresAt`. `now` is the server's clock, so the first render matches its HTML. */
export function useRemaining(expiresAt: string, now: number): number {
  const [current, setCurrent] = useState(now);
  useEffect(() => {
    if (behind === null) {
      const difference = now - Date.now();
      behind = Math.abs(difference) > TOLERANCE_MS ? difference : 0;
    }
    const tick = () => setCurrent(Date.now() + (behind ?? 0));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
    // Only the first `now` counts, see above.
  }, []);
  return Math.max(0, Date.parse(expiresAt) - current);
}
