import type { Metadata } from "next";
import Link from "next/link";
import { Countdown } from "@/components/countdown.tsx";
import { LiveRefresh } from "@/components/live-refresh.tsx";
import { ProblemPage } from "@/components/problem.tsx";
import { PurchaseList } from "@/components/purchase-list.tsx";
import { QuoteRows } from "@/components/quote-rows.tsx";
import { Row, Sheet } from "@/components/sheet.tsx";
import { plural } from "@/lib/format.ts";
import { groupOpen, headline, inProgress, mayChange, splitCancelled, versionOf } from "@/lib/purchases.ts";
import { FINISHED_LIMIT, loadPurchases } from "@/lib/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  const loaded = await loadPurchases();
  const waiting = loaded.ok ? groupOpen(loaded.data.open).waiting.length : 0;
  return { title: waiting > 0 ? `${waiting} waiting` : "Purchases" };
}

function HowToStart() {
  return (
    <section aria-labelledby="start-heading" className="block">
      <h2 id="start-heading">How an agent starts a purchase</h2>
      <ol className="steps">
        <li>Connect your shopping agent to BrowserNet’s MCP server, or to the HTTP API, with an agent key.</li>
        <li>
          Ask it to buy something. It calls <code>request_purchase</code> with the merchant, the item, the quantity, the most it may cost and a reason.
        </li>
        <li>BrowserNet gets the exact price from the merchant. The purchase then shows up here, and nothing is paid until you approve it.</li>
      </ol>
      <p className="note">An agent key can ask for purchases. It can never approve one.</p>
    </section>
  );
}

export default async function PurchasesPage() {
  const loaded = await loadPurchases();
  if (!loaded.ok) return <ProblemPage problem={loaded.problem} />;

  const { open, finished } = loaded.data;
  const { waiting, active } = groupOpen(open);
  const now = Date.now();
  const { cancelled, rest } = splitCancelled(finished, now);
  const empty = open.length === 0 && finished.length === 0;

  return (
    <>
      <LiveRefresh version={versionOf([...open, ...finished])} active={inProgress(open)} watching={mayChange([...open, ...finished])} source="/live" />
      <header className="page-head">
        <h1>
          {waiting.length > 0
            ? `${plural(waiting.length, "purchase")} ${waiting.length === 1 ? "is" : "are"} waiting for you`
            : empty
              ? "No purchases yet"
              : "Nothing is waiting for you"}
        </h1>
        <p className="lede">
          {waiting.length > 0
            ? "Nothing is paid until you approve the exact total."
            : "When an agent wants to buy something, you decide here before anything is paid."}
        </p>
      </header>

      {waiting.map((purchase) => (
        <article key={purchase.id} className="block" aria-labelledby={`waiting-${purchase.id}`}>
          <h2 id={`waiting-${purchase.id}`}>{headline(purchase)}</h2>
          <Sheet tone="asks">
            <QuoteRows purchase={purchase} />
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
