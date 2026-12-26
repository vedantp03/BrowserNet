import { type Failure, formatMoney, type Handoff, type Order, orderNumberOf, type Purchase, type Receipt, type Shipment } from "@browsernet/contracts";
import { FAILURE_COPY, HANDOFF_COPY } from "../lib/copy.ts";
import { isPlayed, paymentFact } from "../lib/purchases.ts";
import { plainText } from "../lib/text.ts";
import { localTimes } from "../lib/times.ts";
import { ExternalLink } from "./external-link.tsx";
import { RefreshButton } from "./refresh-button.tsx";
import { Row, Sheet } from "./sheet.tsx";

export function WalletStep({ url, purchase }: { url: string; purchase: Purchase }) {
  const { approval, walletMaxCharge } = purchase;
  return (
    <Sheet tone="asks">
      <Row label="Next step">
        <p className="lead">Approve this payment in your wallet.</p>
        <p>BrowserNet cannot pay until your wallet agrees to the same total.</p>
        {approval && walletMaxCharge !== null && (
          <p className="callout">
            Your wallet would let the merchant charge up to {formatMoney(walletMaxCharge, approval.currency)}. BrowserNet pays{" "}
            {formatMoney(approval.total, approval.currency)}, and your wallet adds the rest by itself as a buffer. This is a test payment, so no money
            moves.
          </p>
        )}
        <ExternalLink url={url} button="primary">
          Open your wallet
        </ExternalLink>
      </Row>
    </Sheet>
  );
}

export function HandoffSheet({ purchase, handoff }: { purchase: Purchase; handoff: Handoff }) {
  const copy = HANDOFF_COPY[handoff.reason];
  return (
    <Sheet tone="inverse">
      <Row label="What happened">
        <p>{copy.sentence}</p>
      </Row>
      <Row label="Payment">
        <p>{paymentFact(purchase)}</p>
      </Row>
      <Row label="Next step">
        <p className="lead">{copy.next}</p>
        <div className="actions">
          <ExternalLink url={handoff.continueUrl} button="plain">
            Open the merchant’s page
          </ExternalLink>
          <RefreshButton />
        </div>
      </Row>
      <Row label="Recorded detail">
        <p>
          <bdi>{plainText(handoff.message)}</bdi>
        </p>
      </Row>
    </Sheet>
  );
}

export function FailureSheet({ purchase, failure }: { purchase: Purchase; failure: Failure }) {
  const copy = FAILURE_COPY[failure.code];
  return (
    <Sheet>
      <Row label="Payment">
        <p>{paymentFact(purchase)}</p>
      </Row>
      {(failure.expected || failure.observed) && (
        <Row label="Difference">
          <table className="figures figures-text">
            <caption className="visually-hidden">What was expected and what the checkout showed</caption>
            <tbody>
              {failure.expected && (
                <tr>
                  <th scope="row">Expected</th>
                  <td>
                    <bdi>{plainText(failure.expected, 300)}</bdi>
                  </td>
                </tr>
              )}
              {failure.observed && (
                <tr>
                  <th scope="row">Seen at the checkout</th>
                  <td>
                    <bdi>{plainText(failure.observed, 300)}</bdi>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </Row>
      )}
      <Row label="Next step">
        <p className="lead">{copy.next}</p>
        <ExternalLink url={failure.continueUrl}>Open the merchant’s page</ExternalLink>
      </Row>
      <Row label="Recorded detail">
        <p>
          <bdi>{plainText(failure.message)}</bdi>
        </p>
      </Row>
    </Sheet>
  );
}

function refundText(purchase: Purchase): string | null {
  const { order } = purchase;
  if (!order) return null;
  if (order.refunded > 0) {
    const refunded = formatMoney(order.refunded, order.currency);
    return order.refunded >= order.total ? `${refunded}, the full amount` : `${refunded} of ${formatMoney(order.total, order.currency)}`;
  }
  return order.status === "cancelled" ? "None recorded yet. Ask the merchant when it will arrive." : null;
}

const SHIPMENT_COPY: Readonly<Record<Shipment["status"], string>> = {
  shipped: "The merchant says it was sent.",
  delayed: "The merchant says it is delayed.",
  out_for_delivery: "The merchant says it is out for delivery.",
  delivered: "The merchant says it was delivered.",
  problem: "The merchant reports a problem with the delivery. Contact them about it.",
};

function DeliveryRow({ order }: { order: Order }) {
  if (order.status === "cancelled") return null;
  const { shipment } = order;
  return (
    <Row label="Delivery">
      <p className="lead">{shipment ? SHIPMENT_COPY[shipment.status] : "The merchant has not said that it was sent."}</p>
      {order.arrival !== undefined && (shipment === undefined || shipment.status === "shipped" || shipment.status === "delayed") && (
        <p>
          Delivery estimate: <bdi>{plainText(order.arrival, 200)}</bdi>
        </p>
      )}
      {(shipment?.carrier || shipment?.trackingNumber) && (
        <p>
          <bdi>{plainText([shipment.carrier, shipment.trackingNumber].filter(Boolean).join(", "), 170)}</bdi>
        </p>
      )}
      <ExternalLink url={shipment?.trackingUrl}>Track the parcel</ExternalLink>
    </Row>
  );
}

export async function OrderSheet({ purchase, receipt }: { purchase: Purchase; receipt: Receipt | null }) {
  const { dayTime } = await localTimes();
  const { order, approval, card } = purchase;
  if (!order) return null;
  const total = formatMoney(order.total, order.currency);
  const approved = approval && formatMoney(approval.total, approval.currency);
  const differs = approval && (approval.total !== order.total || approval.currency !== order.currency);
  const refund = refundText(purchase);
  const isPlay = isPlayed(purchase);
  const number = isPlay ? (order.label ?? order.id) : orderNumberOf(purchase);

  return (
    <Sheet>
      {order.status === "cancelled" && (
        <Row label="Reason">
          {order.cancelReason ? (
            <>
              <blockquote>
                <bdi>{plainText(order.cancelReason, 300)}</bdi>
              </blockquote>
              <p className="note">Written by the merchant.</p>
            </>
          ) : (
            <p className="lead">The merchant gave no reason. Ask them why.</p>
          )}
        </Row>
      )}
      <Row label="Order">
        <p className="lead">{number === null ? "The store has not given it a number yet." : <bdi>{plainText(number, 120)}</bdi>}</p>
        {isPlay ? <p className="note">BrowserNet made this number up. The store does not know it.</p> : <ExternalLink url={order.permalinkUrl}>Open the order page</ExternalLink>}
        {!isPlay && purchase.orderCheckedAt && <p className="note">BrowserNet last checked it with the merchant on {dayTime(purchase.orderCheckedAt)}.</p>}
      </Row>
      {!isPlay && <DeliveryRow order={order} />}
      <Row label="Order total">
        <p className="amount">{total}</p>
        {differs ? (
          <p className="callout">You approved {approved}, but the merchant’s order says {total}. Ask the merchant about the difference.</p>
        ) : (
          <p className="note">The same total that you approved.</p>
        )}
      </Row>
      {refund && (
        <Row label="Refund">
          <p className="lead">{refund}</p>
        </Row>
      )}
      {!isPlay && card && (
        <Row label="Card">
          <p>
            <span className="card-brand">{plainText(card.brand, 40)}</span> ending in {plainText(card.last4, 4)}
          </p>
        </Row>
      )}
      {approval && (
        <Row label="Approved">
          <p>By you, {dayTime(approval.approvedAt)}</p>
        </Row>
      )}
      {receipt ? (
        <Row label="Confirmed">
          <p>{dayTime(receipt.confirmedAt)}</p>
          <p className="note">
            Record seal <code>{plainText(receipt.auditHead, 16)}</code>
          </p>
        </Row>
      ) : (
        <Row label="Receipt">
          <p>BrowserNet has not issued a receipt for this order. Reload the page to try again.</p>
        </Row>
      )}
    </Sheet>
  );
}
