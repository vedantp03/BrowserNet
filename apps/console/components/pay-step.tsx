import { formatMoney, type Handoff, type Purchase } from "@browsernet/contracts";
import { callOffPurchase, checkPurchase } from "../app/purchases/[id]/actions.ts";
import { CALL_OFF_QUESTION } from "../lib/purchases.ts";
import { plainText } from "../lib/text.ts";
import { ActionButton } from "./action-button.tsx";
import { ExternalLink } from "./external-link.tsx";
import { Row, Sheet } from "./sheet.tsx";

/** The store's checkout page, on its own site or on Shop's, is the only place where this purchase can be paid, and only by the owner. */
export function PayStep({ purchase, handoff }: { purchase: Purchase; handoff: Handoff }) {
  const { approval, id } = purchase;
  const store = plainText(purchase.merchantName, 60);
  const total = approval && formatMoney(approval.total, approval.currency);
  const asksMore = purchase.cautions.some(({ code }) => code === "MERCHANT_ASKS_MORE");
  const atShop = handoff.continueUrl !== undefined && new URL(handoff.continueUrl).hostname === "shop.app";
  const fields = { purchaseId: id };
  return (
    <Sheet tone="asks">
      <Row label="Next step">
        <p className="lead">Pay on the store’s checkout page.</p>
        <p>
          {atShop ? "It opens at Shop, which runs the store’s checkout." : "It opens at the store."} The page can take a few seconds to fill in. {total && <>Pay only when it shows the delivery and a total of {total}.</>}
        </p>
        {asksMore && <p>{store} may ask you something more on that page. That can change the total, so look at it again before you pay.</p>}
        {atShop && <p className="callout">The button on that page is called Approve too, and that one charges your card.</p>}
        <ExternalLink url={handoff.continueUrl} button="primary">
          {`Pay at ${store}`}
        </ExternalLink>
      </Row>
      <Row label="After you pay">
        <p>BrowserNet notices the order by itself, and this page changes when it does.</p>
        <ActionButton action={checkPurchase} busy="Asking the store" fields={fields}>
          I have paid, check now
        </ActionButton>
      </Row>
      <Row label="Changed your mind?">
        <p>If you have not paid, call this off. It does not cancel an order that you already placed.</p>
        <ActionButton action={callOffPurchase} busy="Calling it off" fields={fields} confirm={CALL_OFF_QUESTION}>
          I am not buying this
        </ActionButton>
      </Row>
    </Sheet>
  );
}
