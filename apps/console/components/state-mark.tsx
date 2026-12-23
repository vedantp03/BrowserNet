import type { Purchase } from "@browsernet/contracts";
import { STATE_COPY, type Tone } from "../lib/copy.ts";
import { isPlayed } from "../lib/purchases.ts";

/** Shape carries the meaning together with the words, so nothing depends on seeing color. */
const SHAPES: Record<Tone, React.ReactNode> = {
  asks: <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="3" />,
  working: (
    <>
      <circle cx="7" cy="7" r="5.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M7 1.75a5.25 5.25 0 0 1 0 10.5z" fill="currentColor" />
    </>
  ),
  done: <circle cx="7" cy="7" r="6" fill="currentColor" />,
  stopped: <path d="M2.5 2.5l9 9m0-9l-9 9" fill="none" stroke="currentColor" strokeWidth="2" />,
  attention: <path d="M7 .75L13.25 7 7 13.25.75 7z" fill="currentColor" />,
};

export function StateMark({ purchase }: { purchase: Purchase }) {
  const { label, tone } = STATE_COPY[purchase.state];
  return (
    <span className={`mark mark-${tone}`}>
      <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true" focusable="false">
        {SHAPES[tone]}
      </svg>
      {isPlayed(purchase) ? "Done with play money" : label}
    </span>
  );
}
