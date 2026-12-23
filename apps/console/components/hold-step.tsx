import type { Purchase } from "@browsernet/contracts";
import Link from "next/link";
import { callOffPurchase, retryPurchase } from "../app/purchases/[id]/actions.ts";
import { plainText } from "../lib/text.ts";
import { ActionButton } from "./action-button.tsx";
import { Row, Sheet } from "./sheet.tsx";

/** What the owner can do for a purchase that has no price before they have seen to their account. */
export function HoldStep({ purchase, isConnected }: { purchase: Purchase; isConnected: boolean }) {
  const fields = { purchaseId: purchase.id };
  const missing = purchase.hold && <p className="lead">{plainText(purchase.hold.message, 500)}</p>;
  return (
    <Sheet tone="asks">
      {isConnected ? (
        <Row label="What is missing">
          {missing}
          <p>BrowserNet does not notice by itself when you have changed that, so have it look again. Nothing is bought before you approve it.</p>
          <ActionButton action={retryPurchase} busy="Trying again" fields={fields} primary>
            Try again
          </ActionButton>
        </Row>
      ) : (
        <Row label="What is missing">
          {missing}
          <p>Once your account is connected, this goes on by itself and you see the price here. Nothing is bought before you approve it.</p>
          <Link className="button button-primary" href="/connections">
            Go to Connections
          </Link>
        </Row>
      )}
      <Row label="Changed your mind?">
        <p>Then nothing is bought, and your agent is told that this is over.</p>
        <ActionButton action={callOffPurchase} busy="Calling it off" fields={fields}>
          I do not want this
        </ActionButton>
      </Row>
    </Sheet>
  );
}
