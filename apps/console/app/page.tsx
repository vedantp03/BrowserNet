import type { StoreAccountStatus } from "@browsernet/contracts";
import type { Metadata } from "next";
import Link from "next/link";
import { Countdown } from "@/components/countdown.tsx";
import { LiveRefresh } from "@/components/live-refresh.tsx";
import { ProblemPage } from "@/components/problem.tsx";
import { PurchaseList } from "@/components/purchase-list.tsx";
import { QuoteRows } from "@/components/quote-rows.tsx";
import { Row, Sheet } from "@/components/sheet.tsx";
import { plural } from "@/lib/format.ts";
import { groupOpen, headline, inProgress, listVersion, mayChange, splitCancelled } from "@/lib/purchases.ts";
import { agentName, FINISHED_LIMIT, loadPurchases, loadStoreAccount } from "@/lib/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  const loaded = await loadPurchases();
  const groups = loaded.ok ? groupOpen(loaded.data.open) : null;
  const waiting = groups === null ? 0 : groups.waiting.length + groups.toPay.length;
  return { title: waiting > 0 ? `${waiting} waiting` : "Purchases" };
}

function HowToStart() {
  return (
    <section aria-labelledby="start-heading" className="block">
      <h2 id="start-heading">How an agent starts a purchase</h2>
      <ol className="steps">
        <li>
          <Link href="/connections">Connect your shopping agent</Link>, such as Claude Code, Codex or Cursor.
        </li>
        <li>Ask it to buy something, and tell it the most you want to spend.</li>
        <li>BrowserNet gets the exact total from the store. The purchase then shows up here, and nothing is paid until you have approved it.</li>
      </ol>
      <p className="note">An agent can ask for purchases. It can never approve one.</p>
    </section>
  );
}

/** Without this account no store knows where to deliver, so everything that agents ask for has to wait. */
function StoreAccountNotice({ account }: { account: StoreAccountStatus | null }) {
  if (account === null || account.state === "connected") return null;
  return (
    <p className="callout notice">
      {account.state === "expired" ? "Your Shop sign-in has ended, so your agents cannot buy anything." : "Your agents cannot buy anything until you connect your Shop account."}{" "}
      <Link href="/connections">Go to Connections</Link>
    </p>
  );
}

export default async function PurchasesPage() {
  const [loaded, storeAccount] = await Promise.all([loadPurchases(), loadStoreAccount()]);
  if (!loaded.ok) return <ProblemPage problem={loaded.problem} />;

  const account = storeAccount.ok ? storeAccount.data : null;
  const { open, finished } = loaded.data;
  const { waiting, toPay, active } = groupOpen(open);
  const asks = waiting.length + toPay.length;
  const onHold = open.filter(({ state }) => state === "on_hold").length;
  const agents = new Map(await Promise.all(waiting.map(async ({ agentId }) => [agentId, await agentName(agentId)] as const)));
  const now = Date.now();
  const { cancelled, rest } = splitCancelled(finished, now);
  const empty = open.length === 0 && finished.length === 0;

  return (
    <>
      <LiveRefresh version={listVersion([...open, ...finished], account)} active={inProgress(open)} watching={mayChange([...open, ...finished]) || (account !== null && account.state !== "connected")} source="/live" />
      <header className="page-head">
        <h1>
          {asks > 0
            ? `${plural(asks, "purchase")} ${asks === 1 ? "is" : "are"} waiting for you`
            : onHold > 0
              ? `${plural(onHold, "purchase")} ${onHold === 1 ? "waits" : "wait"} for your Shop account`
              : empty
                ? "No purchases yet"
                : "Nothing is waiting for you"}
        </h1>
        <p className="lede">
          {waiting.length > 0
            ? "Nothing is paid until you approve the exact total."
            : toPay.length > 0
              ? "You approved the total. Nothing is paid before you do that yourself, on the store's own page."
              : onHold > 0
                ? "There is no price before the store knows where to deliver. Nothing is bought until you approve the exact total."
                : "When an agent wants to buy something, you decide here before anything is paid."}
        </p>
      </header>

      <StoreAccountNotice account={account} />

      {toPay.length > 0 && (
        <section aria-labelledby="to-pay-heading" className="block">
          <h2 id="to-pay-heading">Ready for you to pay</h2>
          <PurchaseList purchases={toPay} />
        </section>
      )}
      {waiting.map((purchase) => (
        <article key={purchase.id} className="block" aria-labelledby={`waiting-${purchase.id}`}>
          <h2 id={`waiting-${purchase.id}`}>{headline(purchase)}</h2>
          <Sheet tone="asks">
            <QuoteRows purchase={purchase} agent={agents.get(purchase.agentId) ?? purchase.agentId} />
            <Row label="Your decision">
              {purchase.quote && <Countdown expiresAt={purchase.quote.expiresAt} now={now} />}
              <Link className="button button-primary" href={`/purchases/${purchase.id}`} aria-describedby={`waiting-${purchase.id}`}>
                Review and decide
              </Link>
            </Row>
          </Sheet>
        </article>
      ))}

      {cancelled.length > 0 && (
        <section aria-labelledby="cancelled-heading" className="block">
          <h2 id="cancelled-heading">Cancelled by the merchant this week</h2>
          <PurchaseList purchases={cancelled} />
        </section>
      )}
      {active.length > 0 && (
        <section aria-labelledby="active-heading" className="block">
          <h2 id="active-heading">Active</h2>
          <PurchaseList purchases={active} />
        </section>
      )}
      {rest.length > 0 && (
        <section aria-labelledby="finished-heading" className="block">
          <h2 id="finished-heading">Finished</h2>
          <PurchaseList purchases={rest} />
          {finished.length === FINISHED_LIMIT && <p className="note">Only the latest {FINISHED_LIMIT} are listed.</p>}
        </section>
      )}
      {empty && <HowToStart />}
    </>
  );
}
