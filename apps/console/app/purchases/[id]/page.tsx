import { isPlayMoney, TEXT_AGENT } from "@browsernet/contracts";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DecisionPanel } from "@/components/decision-panel.tsx";
import { HoldStep } from "@/components/hold-step.tsx";
import { LiveRefresh } from "@/components/live-refresh.tsx";
import { FailureSheet, HandoffSheet, OrderSheet, WalletStep } from "@/components/outcome.tsx";
import { CheckoutOver, OrderChoice } from "@/components/order-choice.tsx";
import { PayStep } from "@/components/pay-step.tsx";
import { ProblemPage } from "@/components/problem.tsx";
import { QuoteRows } from "@/components/quote-rows.tsx";
import { Row, Sheet } from "@/components/sheet.tsx";
import { StateMark } from "@/components/state-mark.tsx";
import { Timeline } from "@/components/timeline.tsx";
import { PurchaseIdSchema } from "@/lib/api.ts";
import { amountOf, explanation, headline, inProgress, isToPay, paymentFact, versionOf } from "@/lib/purchases.ts";
import { agentName, connect, loadPurchase, loadStoreAccount } from "@/lib/server.ts";

interface Props {
  params: Promise<{ id: string }>;
}

const STATUS_ID = "purchase-status";

async function load(params: Props["params"]) {
  const id = PurchaseIdSchema.safeParse((await params).id);
  if (!id.success) notFound();
  const loaded = await loadPurchase(id.data);
  if (!loaded.ok && loaded.problem.kind === "service" && loaded.problem.code === "NOT_FOUND") notFound();
  return loaded;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const loaded = await load(params);
  return { title: loaded.ok ? headline(loaded.data.purchase) : "Purchase" };
}

async function loadReceipt(id: string) {
  const connection = await connect();
  if (!connection.ok) return null;
  const receipt = await connection.api.receipt(id);
  return receipt.ok ? receipt.data : null;
}

export default async function PurchasePage({ params }: Props) {
  const loaded = await load(params);
  if (!loaded.ok) return <ProblemPage problem={loaded.problem} />;

  const { purchase, audit } = loaded.data;
  const { state, quote, quoteHash, failure, handoff, order } = purchase;
  const receipt = order ? await loadReceipt(purchase.id) : null;
  const amount = amountOf(purchase);
  const deciding = state === "awaiting_approval" && quote !== null && quoteHash !== null && amount !== null;
  const toPay = isToPay(purchase);
  const checkoutOver = state === "handed_off" && handoff?.reason === "CHECKOUT_OVER";
  const agent = await agentName(purchase.agentId);
  const account = state === "on_hold" ? await loadStoreAccount() : null;
  const mustConnect = account !== null && account.ok && account.data !== null && account.data.state !== "connected";

  return (
    <>
      <LiveRefresh version={versionOf(loaded.data)} active={inProgress([purchase])} source={`/live?purchase=${purchase.id}`} />
      <p className="back">
        <Link href="/">All purchases</Link>
      </p>
      <header className="page-head" id={STATUS_ID} tabIndex={-1} aria-live="polite">
        <StateMark purchase={purchase} />
        <h1>{headline(purchase)}</h1>
        <p className="lede">{explanation(purchase)}</p>
      </header>

      {audit && !audit.intact && (
        <p className="callout callout-strong warning">
          BrowserNet’s record of this purchase fails its integrity check: something was changed after it was written. Do not rely on this page
          {deciding && ", and do not approve,"} until you know why.
        </p>
      )}
      {purchase.walletApprovalUrl !== null && <WalletStep url={purchase.walletApprovalUrl} purchase={purchase} />}
      {state === "on_hold" && <HoldStep purchase={purchase} isConnected={!mustConnect} />}
      {/* When the payment page is gone, an order that was found is the first thing to look at. */}
      {checkoutOver && <OrderChoice purchase={purchase} />}
      {state === "handed_off" && handoff && (toPay ? <PayStep purchase={purchase} handoff={handoff} /> : checkoutOver ? <CheckoutOver purchase={purchase} /> : <HandoffSheet purchase={purchase} handoff={handoff} />)}
      {toPay && <OrderChoice purchase={purchase} />}
      {state === "failed" && failure && <FailureSheet purchase={purchase} failure={failure} />}
      {state === "abandoned" && (
        <Sheet>
          <Row label="Payment">
            <p>{paymentFact(purchase)}</p>
          </Row>
        </Sheet>
      )}
      {order && <OrderSheet purchase={purchase} receipt={receipt} />}

      <section className="block" aria-labelledby="quote-heading">
        <h2 id="quote-heading" className={deciding ? "visually-hidden" : undefined}>
          {quote ? "The quote" : "The request"}
        </h2>
        <Sheet {...(deciding && { tone: "asks" as const })}>
          <QuoteRows purchase={purchase} agent={agent} />
          {deciding && (
            <Row label="Your decision">
              <DecisionPanel
                purchaseId={purchase.id}
                quoteHash={quoteHash}
                amount={amount}
                expiresAt={quote.expiresAt}
                now={Date.now()}
                statusId={STATUS_ID}
                payer={isPlayMoney(purchase) ? "nobody" : purchase.payer}
              />
            </Row>
          )}
        </Sheet>
      </section>

      <Timeline audit={audit} of={{ isPlay: isPlayMoney(purchase), isByText: purchase.agentId === TEXT_AGENT.id }} />
    </>
  );
}
