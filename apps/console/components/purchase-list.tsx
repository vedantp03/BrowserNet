import type { Order, Purchase } from "@browsernet/contracts";
import Link from "next/link";
import { stateSentence } from "../lib/copy.ts";
import { amountOf, headline, isPlayed, itemSummary } from "../lib/purchases.ts";
import { plainText } from "../lib/text.ts";
import { localTimes } from "../lib/times.ts";
import { StateMark } from "./state-mark.tsx";

const SHIPMENT_REMARK = {
  none: "The merchant confirmed the order",
  shipped: "The merchant says it was sent",
  delayed: "The merchant says it is delayed",
  out_for_delivery: "The merchant says it is out for delivery",
  delivered: "The merchant says it was delivered",
  problem: "The merchant reports a problem with the delivery",
} as const;

function cancelRemark(order: Order | null): string {
  if (order === null || order.refunded === 0) return "The order is not coming, and no refund is recorded yet";
  return order.refunded >= order.total ? "The order is not coming, and it was refunded in full" : "The order is not coming, and part of it was refunded";
}

function remark(purchase: Purchase): string {
  if (purchase.walletApprovalUrl !== null) return "Next step: approve it in your wallet";
  if (purchase.state === "on_hold") return "Next step: see to your Shop account";
  if (purchase.candidates.length > 0) return "Next step: say whether an order that was found is this one";
  if (purchase.state === "handed_off" || purchase.state === "failed") return headline(purchase);
  if (purchase.state === "abandoned") return headline(purchase);
  if (isPlayed(purchase)) return "The store has no order";
  if (purchase.state === "confirmed") return SHIPMENT_REMARK[purchase.order?.shipment?.status ?? "none"];
  if (purchase.state === "cancelled") return cancelRemark(purchase.order);
  return stateSentence(purchase);
}

export async function PurchaseList({ purchases }: { purchases: readonly Purchase[] }) {
  const { dayTime } = await localTimes();
  return (
    <ul className="ledger">
      {purchases.map((purchase) => (
        <li key={purchase.id}>
          <StateMark purchase={purchase} />
          <div className="ledger-what">
            <Link href={`/purchases/${purchase.id}`}>
              <bdi>{itemSummary(purchase)}</bdi>
            </Link>
            <p className="note">
              <bdi>{plainText(purchase.merchantName, 120)}</bdi>. {remark(purchase)}
            </p>
          </div>
          <span className="ledger-amount">{amountOf(purchase) ?? "No price"}</span>
          <time className="note" dateTime={purchase.updatedAt}>
            {dayTime(purchase.updatedAt)}
          </time>
        </li>
      ))}
    </ul>
  );
}
