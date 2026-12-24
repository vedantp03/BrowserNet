import { type AppInfo, FailureCodeSchema, type Metrics, PurchaseStateSchema } from "@browsernet/contracts";
import type { Metadata } from "next";
import { ProblemPage } from "@/components/problem.tsx";
import { Row, Sheet } from "@/components/sheet.tsx";
import { FAILURE_COPY, PLAYED, STATE_COPY } from "@/lib/copy.ts";
import { formatDuration, formatRate, plural } from "@/lib/format.ts";
import { connect } from "@/lib/server.ts";
import { plainText } from "@/lib/text.ts";

export const metadata: Metadata = { title: "Metrics" };

function Counts({ heading, counts, name }: { heading: string; counts: Record<string, number>; name: (key: string) => string }) {
  const rows = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .sort(([, a], [, b]) => b - a);
  if (rows.length === 0) return null;
  return (
    <table className="figures">
      <caption>{heading}</caption>
      <tbody>
        {rows.map(([key, count]) => (
          <tr key={key}>
            <th scope="row">{name(key)}</th>
            <td>{count}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const stateName = (mode: AppInfo["mode"]) => (key: string) => {
  const state = PurchaseStateSchema.safeParse(key);
  if (mode === "play" && state.data === "confirmed") return PLAYED;
  return state.success ? STATE_COPY[state.data].label : plainText(key, 80);
};
const failureName = (key: string) => {
  const code = FailureCodeSchema.safeParse(key);
  return code.success ? FAILURE_COPY[code.data].title : plainText(key, 80);
};

function summary({ purchases, submitted }: Metrics, mode: AppInfo["mode"]): string {
  if (purchases === 0) return "No agent has asked for a purchase yet. The figures fill in as purchases finish.";
  const asked = `Agents have asked for ${plural(purchases, "purchase")}, and`;
  if (mode === "live") return `${asked} ${submitted === 1 ? "one of them" : `${submitted} of them`} became an order. You paid each one yourself, so BrowserNet submitted no payment.`;
  return mode === "play" ? `${asked} ${submitted} of them went all the way with play money.` : `${asked} BrowserNet submitted a payment for ${submitted} of them.`;
}

export default async function MetricsPage() {
  const connection = await connect();
  if (!connection.ok) return <ProblemPage problem={connection.problem} />;
  const [result, info] = await Promise.all([connection.api.metrics(), connection.api.info()]);
  if (!result.ok) return <ProblemPage problem={result.problem} />;
  if (!info.ok) return <ProblemPage problem={info.problem} />;
  const metrics = result.data;
  const { mode } = info.data;
  const isOwnerPaying = mode === "live";
  const median = metrics.medianApprovalToConfirmedMs;

  return (
    <>
      <header className="page-head">
        <h1>How purchases turn out</h1>
        <p className="lede">
          {summary(metrics, mode)}
        </p>
      </header>

      {/* With play money there are no payments and no orders to count. */}
      {mode !== "play" && (
        <Sheet>
          <Row label="Completed">
            <p className="amount">{formatRate(metrics.confirmedCompletionRate)}</p>
            <p>{isOwnerPaying ? "Of the orders that stores confirmed, the share that was not cancelled later." : "Of the payments BrowserNet submitted, the share that became an order and was not cancelled later."} Higher is better.</p>
          </Row>
          <Row label="Cancelled">
            <p className="amount">{formatRate(metrics.cancelRate)}</p>
            <p>{isOwnerPaying ? "The share of these orders that the store cancelled later." : "The share of submitted payments whose order the merchant cancelled later."}</p>
          </Row>
          {/* Both are about payments that BrowserNet submits, and there it submits none. */}
          {!isOwnerPaying && (
            <>
              <Row label="Unknown">
                <p className="amount">{formatRate(metrics.unknownOutcomeRate)}</p>
                <p>The share of submitted payments where the merchant never said whether the order was placed. You had to check these yourself. Lower is better.</p>
              </Row>
              <Row label="Typical wait">
                <p className="amount">{median === null ? "No data yet" : formatDuration(median)}</p>
                <p>The time from your approval to the merchant’s confirmation. Half of the confirmed purchases took less than this.</p>
              </Row>
            </>
          )}
        </Sheet>
      )}

      <div className="block columns">
        <Counts heading="Where purchases are now" counts={metrics.byState} name={stateName(mode)} />
        <Counts heading="Why purchases stopped" counts={metrics.byFailure} name={failureName} />
      </div>
    </>
  );
}
