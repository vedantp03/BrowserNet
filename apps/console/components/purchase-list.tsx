import type { Purchase } from "@browsernet/contracts";
import Link from "next/link";
import { STATE_COPY } from "../lib/copy.ts";
import { formatDayTime } from "../lib/format.ts";
import { amountOf, headline, itemSummary } from "../lib/purchases.ts";
import { plainText } from "../lib/text.ts";
import { StateMark } from "./state-mark.tsx";

function remark(purchase: Purchase): string {
  if (purchase.walletApprovalUrl !== null) return "Next step: approve it in your wallet";
  if (purchase.state === "handed_off" || purchase.state === "failed") return headline(purchase);
  if (purchase.state === "abandoned") return headline(purchase);
  return STATE_COPY[purchase.state].sentence;
}

export function PurchaseList({ purchases }: { purchases: readonly Purchase[] }) {
  return (
    <ul className="ledger">
      {purchases.map((purchase) => (
        <li key={purchase.id}>
          <StateMark state={purchase.state} />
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
            {formatDayTime(purchase.updatedAt)}
          </time>
        </li>
      ))}
    </ul>
  );
}
