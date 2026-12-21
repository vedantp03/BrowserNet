import { formatMoney, type Purchase } from "@browsernet/contracts";
import Link from "next/link";
import { ROUTE_COPY } from "../lib/copy.ts";
import { cautionCopy } from "../lib/purchases.ts";
import { plainText, safeLink } from "../lib/text.ts";
import { Row } from "./sheet.tsx";

/** The quote as the owner approves it: who gets paid, for what, how the total is made up, and why. */
export function QuoteRows({ purchase }: { purchase: Purchase }) {
  const { quote, request } = purchase;
  const merchant = plainText(purchase.merchantName, 120);
  const money = (amount: number) => (quote ? formatMoney(amount, quote.currency) : "");

  // Advice for a decision. Once that is made, a list of old doubts would only confuse.
  const cautions = purchase.state === "awaiting_approval" ? purchase.cautions.map((caution) => cautionCopy(caution, purchase.merchantName)) : [];

  return (
    <>
      {cautions.length > 0 && (
        <Row label="Before you pay">
          {cautions.map(({ text, purchaseId }) => (
            <p key={text} className="callout">
              {text} {purchaseId !== null && <Link href={`/purchases/${purchaseId}`}>See that purchase</Link>}
            </p>
          ))}
        </Row>
      )}
      <Row label="Merchant">
        <p className="lead">
          <bdi>{merchant}</bdi>
        </p>
        {quote && (
          <p className="note">
            {safeLink(quote.merchantOrigin)?.host}. {ROUTE_COPY[quote.route]}.
          </p>
        )}
      </Row>

      <Row label="Items">
        {quote ? (
          <table className="figures">
            <caption className="visually-hidden">Items in this quote</caption>
            <tbody>
              {quote.lines.map((line, index) => (
                <tr key={`${line.sku}-${index}`}>
                  <th scope="row">
                    <span className="lead">
                      {line.quantity} × <bdi>{plainText(line.title, 200)}</bdi>
                    </span>
                    <span className="note">
                      {plainText(line.sku, 64)}
                      {line.quantity > 1 && `, ${money(line.unitPrice)} each`}
                    </span>
                  </th>
                  <td>{money(line.unitPrice * line.quantity)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <>
            <p className="lead">
              {request.quantity} × {request.sku}
            </p>
            <p className="note">The agent asked for this item. There is no price from the merchant.</p>
          </>
        )}
      </Row>

      {quote && (
        <Row label="Cost">
          <table className="figures">
            <caption className="visually-hidden">How the total is made up</caption>
            <tbody>
              <tr>
                <th scope="row">Subtotal</th>
                <td>{money(quote.totals.subtotal)}</td>
              </tr>
              <tr>
                <th scope="row">Shipping</th>
                <td>{money(quote.totals.shipping)}</td>
              </tr>
              <tr>
                <th scope="row">Tax</th>
                <td>{money(quote.totals.tax)}</td>
              </tr>
              {quote.totals.discount > 0 && (
                <tr>
                  <th scope="row">Discount</th>
                  <td>−{money(quote.totals.discount)}</td>
                </tr>
              )}
              <tr className="total">
                <th scope="row">Total</th>
                <td>{money(quote.totals.total)}</td>
              </tr>
            </tbody>
          </table>
        </Row>
      )}

      <Row label="Agent’s claim">
        <blockquote>
          <bdi>{plainText(request.reason)}</bdi>
        </blockquote>
        <p className="note">
          Written by the agent <bdi>{plainText(purchase.agentId, 80)}</bdi>. BrowserNet has not checked it.
          {quote && ` The agent asked to spend at most ${money(request.maxTotal)}.`}
        </p>
      </Row>
    </>
  );
}
