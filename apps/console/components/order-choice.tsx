import { formatMoney, isOrderNumber, type Purchase } from "@browsernet/contracts";
import { callOffPurchase, checkPurchase, claimPurchaseOrder } from "../app/purchases/[id]/actions.ts";
import { HANDOFF_COPY } from "../lib/copy.ts";
import { CALL_OFF_QUESTION } from "../lib/purchases.ts";
import { plainText } from "../lib/text.ts";
import { localTimes } from "../lib/times.ts";
import { ActionButton } from "./action-button.tsx";
import { ExternalLink } from "./external-link.tsx";
import { Row, Sheet } from "./sheet.tsx";

/** Orders in the owner's history that could belong to this purchase. Only the owner can know, so BrowserNet asks. */
export async function OrderChoice({ purchase }: { purchase: Purchase }) {
  const { dayTime } = await localTimes();
  const { candidates, id } = purchase;
  if (candidates.length === 0) return null;
  const store = plainText(purchase.merchantName, 60);
  const one = candidates.length === 1;
  return (
    <section className="block" aria-labelledby="choice-heading">
      <h2 id="choice-heading">{one ? "Is this your order?" : "Is one of these your order?"}</h2>
      <p>
        {one ? "This order" : "These orders"} from {store} {one ? "is" : "are"} in your Shop history and could be this purchase. BrowserNet does not guess. If you placed{" "}
        {one ? "it" : "one"} for something else, leave it.
      </p>
      <Sheet tone="asks">
        {candidates.map(({ order, placedAt, items, exact }) => {
          const number = order.label !== undefined && isOrderNumber(order.label) ? ` ${plainText(order.label, 60)}` : "";
          return (
            <Row key={order.id} label={`Order${number}`}>
              <p className="lead">{formatMoney(order.total, order.currency)}</p>
              <p>
                <bdi>{plainText(items, 300)}</bdi>
              </p>
              <p className="note">
                Placed on {dayTime(placedAt)}.{order.status === "cancelled" && " The store has cancelled it."}
                {!exact && " It is not exactly what you approved, so look at it closely."}
              </p>
              <div className="actions">
                <ActionButton action={claimPurchaseOrder} busy="Saving" primary fields={{ purchaseId: id, orderId: order.id }} label={number === "" ? `The order from ${dayTime(placedAt)} is this purchase` : `Order${number} is this purchase`}>
                  This is it
                </ActionButton>
                <ExternalLink url={order.permalinkUrl} button="plain">
                  Look at the order
                </ExternalLink>
              </div>
            </Row>
          );
        })}
      </Sheet>
    </section>
  );
}

/** The store's payment page is gone, and nobody has said whether the owner paid before that. */
export function CheckoutOver({ purchase }: { purchase: Purchase }) {
  const fields = { purchaseId: purchase.id };
  return (
    <Sheet>
      <Row label="If you paid">
        <p>{HANDOFF_COPY.CHECKOUT_OVER.next}</p>
        <ActionButton action={checkPurchase} busy="Asking the store" fields={fields}>
          Check again now
        </ActionButton>
      </Row>
      <Row label="If you did not pay">
        <p>Call this off. If you still want the item, have the agent request it again. Without an order, BrowserNet closes this by itself after a day.</p>
        <ActionButton action={callOffPurchase} busy="Calling it off" fields={fields} confirm={CALL_OFF_QUESTION}>
          I did not buy this
        </ActionButton>
      </Row>
    </Sheet>
  );
}
