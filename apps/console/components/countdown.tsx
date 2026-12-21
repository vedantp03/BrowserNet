"use client";

import { formatCountdown } from "../lib/format.ts";
import { useRemaining } from "./use-remaining.ts";

export function Countdown({ expiresAt, now }: { expiresAt: string; now: number }) {
  const remaining = useRemaining(expiresAt, now);
  return (
    <p className="countdown" role="timer">
      {remaining > 0 ? (
        <>
          This quote expires in <strong>{formatCountdown(remaining)}</strong>
        </>
      ) : (
        "This quote has expired."
      )}
    </p>
  );
}
