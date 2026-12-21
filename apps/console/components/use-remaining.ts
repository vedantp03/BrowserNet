"use client";

import { useEffect, useState } from "react";

/** Milliseconds until `expiresAt`. `now` is the server's clock, so the first render matches its HTML. */
export function useRemaining(expiresAt: string, now: number): number {
  const [current, setCurrent] = useState(now);
  useEffect(() => {
    const tick = () => setCurrent(Date.now());
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, []);
  return Math.max(0, Date.parse(expiresAt) - current);
}
