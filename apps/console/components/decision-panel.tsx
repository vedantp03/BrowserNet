"use client";

import type { Payer } from "@browsernet/contracts";
import { useEffect, useRef, useState } from "react";
import { approvePurchase, declinePurchase } from "../app/purchases/[id]/actions.ts";
import { formatCountdown } from "../lib/format.ts";
import { UNCLEAR } from "../lib/unclear.ts";
import { RefreshButton } from "./refresh-button.tsx";
import { useAnswer } from "./use-answer.ts";
import { useRemaining } from "./use-remaining.ts";

interface Props {
  purchaseId: string;
  quoteHash: string;
  /** The formatted total that belongs to `quoteHash`. */
  amount: string;
  expiresAt: string;
  now: number;
  /** Takes the focus once the decision is recorded and this panel is gone. */
  statusId: string;
  /** Who pays after the approval. Nobody does with play money. */
  payer: Payer | "nobody";
}

/**
 * The approve button is bound to the quote the owner has seen. If a refresh brings a different one,
 * the button goes away until the owner says they have read the new total, so an amount can never
 * change under a click.
 */
export function DecisionPanel({ purchaseId, quoteHash, amount, expiresAt, now, statusId, payer }: Props) {
  const [seen, setSeen] = useState({ quoteHash, amount });
  const [approval, approveAction, approving] = useAnswer(approvePurchase, UNCLEAR.approval);
  const [refusal, declineAction, declining] = useAnswer(declinePurchase, UNCLEAR.decline);
  /** The button that was pressed last. */
  const [pressed, setPressed] = useState<"approve" | "decline" | null>(null);
  const remaining = useRemaining(expiresAt, now);
  const panel = useRef<HTMLDivElement>(null);
  const sent = useRef(false);

  // An accepted decision removes this panel in the same render that delivers the answer, so only the
  // cleanup sees it. A refused one leaves the panel in place, and the focus stays where it was.
  useEffect(() => {
    sent.current = false;
  }, [approval, refusal]);
  useEffect(
    () => () => {
      if (sent.current) document.getElementById(statusId)?.focus();
    },
    [statusId],
  );

  const changed = seen.quoteHash !== quoteHash;
  const outdated = !changed && approval?.kind === "quote_changed" && approval.quoteHash === seen.quoteHash;
  const expired = remaining === 0;
  const busy = approving || declining;
  const answer = pressed === "decline" ? refusal : pressed === "approve" ? approval : (approval ?? refusal);
  const message = answer?.kind === "refused" ? answer.message : null;

  const acknowledge = () => {
    setSeen({ quoteHash, amount });
    // Not the approve button: a held Enter key would then approve.
    panel.current?.focus();
  };

  return (
    <div
      ref={panel}
      tabIndex={-1}
      className="decision"
      onSubmit={() => {
        sent.current = true;
      }}
    >
      <div role="alert">
        {changed && (
          <p className="callout">
            The quote changed. You were shown {seen.amount}, and the total is now <strong>{amount}</strong>. Nothing has been approved.
          </p>
        )}
        {outdated && <p className="callout">This quote is no longer the current one. Nothing has been approved. Refresh to see the new quote.</p>}
        {message && <p className="callout">{message}</p>}
      </div>

      <p className="countdown" role="timer">
        {expired ? (
          "This quote has expired, so it can no longer be approved. The agent has to request the item again."
        ) : (
          <>
            This quote expires in <strong>{formatCountdown(remaining)}</strong>
          </>
        )}
      </p>

      <div className="actions">
        {!expired && changed && (
          <button type="button" className="button" onClick={acknowledge}>
            I have read the new quote
          </button>
        )}
        {!expired && outdated && <RefreshButton primary />}
        {!expired && !changed && !outdated && (
          <form action={approveAction} onSubmit={() => setPressed("approve")}>
            <input type="hidden" name="purchaseId" value={purchaseId} />
            <input type="hidden" name="quoteHash" value={seen.quoteHash} />
            <button type="submit" className="button button-primary" disabled={busy}>
              {approving ? `Approving ${seen.amount}` : `Approve ${seen.amount}`}
            </button>
          </form>
        )}
        <form action={declineAction} onSubmit={() => setPressed("decline")}>
          <input type="hidden" name="purchaseId" value={purchaseId} />
          <button type="submit" className="button" disabled={busy}>
            {declining ? "Declining" : "Decline"}
          </button>
        </form>
      </div>

      {!expired && (
        <p className="note">
          {payer === "owner"
            ? "Approving does not pay anything. BrowserNet compares the store’s live checkout with this quote. If they match, you get the store’s own page to pay on. If anything changed, it stops."
            : payer === "nobody"
              ? "Approving does not pay anything. BrowserNet compares the store’s live checkout with this quote and stops if anything changed, as it would with real money."
              : `Approving lets BrowserNet pay this merchant exactly ${changed ? "the total you approve" : seen.amount}, once. If the price or the items change at the checkout, it stops.`}
        </p>
      )}
    </div>
  );
}
