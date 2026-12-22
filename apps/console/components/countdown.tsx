"use client";

import { formatCountdown } from "../lib/format.ts";
import { useRemaining } from "./use-remaining.ts";

export function Countdown({ expiresAt, now, what = "This quote" }: { expiresAt: string; now: number; what?: string }) {
  const remaining = useRemaining(expiresAt, now);
  return (
    <p className="countdown" role="timer">
      {remaining > 0 ? (
        <>
          {what} expires in <strong>{formatCountdown(remaining)}</strong>
        </>
      ) : (
        `${what} has expired.`
      )}
    </p>
  );
}
