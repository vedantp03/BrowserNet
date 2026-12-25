import { formatMoney, isPlayMoney, type Purchase, TEXT_AGENT, type Totals } from "@browsernet/contracts";
import Link from "next/link";
import { ROUTE_COPY } from "../lib/copy.ts";
import { cautionCopy, requestedItem } from "../lib/purchases.ts";
import { PRODUCT_IMAGE_HOST } from "../lib/security-headers.ts";
import { plainText, safeLink } from "../lib/text.ts";
import { localTimes } from "../lib/times.ts";
import { ExternalLink } from "./external-link.tsx";
import { MerchantMarkdown } from "./merchant-markdown.tsx";
import { Row } from "./sheet.tsx";

function chargesOf({ shipping, tax, discount }: Totals): { label: string; amount: number }[] {
  return [{ label: "Shipping", amount: shipping }, { label: "Tax", amount: tax }, ...(discount > 0 ? [{ label: "Discount", amount: -discount }] : [])];
}

/** Pictures are only loaded from the one place that the content security policy allows. */
function ProductImage({ url }: { url: string | undefined }) {
  const link = safeLink(url);
  if (link?.host !== PRODUCT_IMAGE_HOST) return null;
  // The title is right beside it, so the picture has nothing to add for a screen reader.
  return <img className="product-image" src={link.href} alt="" width={72} height={72} loading="lazy" referrerPolicy="no-referrer" />;
}

/** The quote as the owner approves it: who gets paid, for what, how the total is made up, and why. */
export async function QuoteRows({ purchase, agent }: { purchase: Purchase; agent: string }) {
  const { dayTime } = await localTimes();
  const { quote, listing, request, review } = purchase;
  const merchant = plainText(purchase.merchantName, 120);
  // The owner's own search, where BrowserNet stands in for an agent.
  const isByText = purchase.agentId === TEXT_AGENT.id;
  const money = (amount: number) => (quote ? formatMoney(amount, quote.currency) : "");

  // The store's own words for its charges, when it gave them.
  const charges = review?.charges ?? (quote ? chargesOf(quote.totals) : []);

  // Advice for a decision. Once that is made, a list of old doubts would only confuse.
  const cautions = purchase.state === "awaiting_approval" ? purchase.cautions.map((caution) => cautionCopy(caution, purchase.merchantName, dayTime, isPlayMoney(purchase))) : [];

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
        {purchase.store !== null && (
          <p>
            Web address since {purchase.store.since.slice(0, 4)}, {purchase.store.ratings.value} of 5 from {purchase.store.ratings.count.toLocaleString("en-US")} ratings.
          </p>
        )}
        <ExternalLink url={review?.productUrl}>See it at the store</ExternalLink>
      </Row>

      <Row label="Items">
        {quote ? (
          <table className="figures">
            <caption className="visually-hidden">Items in this quote</caption>
            <tbody>
              {quote.lines.map((line, index) => (
                <tr key={`${line.sku}-${index}`}>
                  <th scope="row">
                    <div className="item">
                      <ProductImage url={line.imageUrl} />
                      <div>
                        <span className="lead">
                          {line.quantity} × <bdi>{plainText(line.title, 200)}</bdi>
                        </span>
                        <span className="note">{[quote.route === "shop" ? null : plainText(line.sku, 64), line.quantity > 1 ? `${money(line.unitPrice)} each` : null].filter(Boolean).join(", ")}</span>
                      </div>
                    </div>
                  </th>
                  <td>{money(line.unitPrice * line.quantity)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <>
            <p className="lead">
              <bdi>{requestedItem(purchase)}</bdi>
            </p>
            <p className="note">
              {listing !== null
                ? `The store lists it at ${formatMoney(listing.price, listing.currency)}${request.quantity > 1 ? " each" : ""}, before delivery and taxes.`
                : purchase.state === "on_hold"
                  ? "There is no price from the merchant yet."
                  : isByText
                    ? "There is no price from the merchant."
                    : "The agent asked for this item. There is no price from the merchant."}
            </p>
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
              {charges.map(({ label, amount }, index) => (
                <tr key={`${label}-${index}`}>
                  <th scope="row">
                    <bdi>{plainText(label, 120)}</bdi>
                  </th>
                  <td>{amount < 0 ? `−${money(-amount)}` : money(amount)}</td>
                </tr>
              ))}
              <tr className="total">
                <th scope="row">Total</th>
                <td>{money(quote.totals.total)}</td>
              </tr>
            </tbody>
          </table>
        </Row>
      )}

      {review?.shipTo && (
        <Row label="Delivery">
          <p className="lead">
            <bdi>{plainText(review.shipTo, 400)}</bdi>
          </p>
          {review.delivery && (
            <p>
              <bdi>{plainText([review.delivery.name, review.delivery.detail].filter(Boolean).join(". "), 500)}</bdi>
            </p>
          )}
        </Row>
      )}

      {review !== null && (review.summary !== null || review.notices.length > 0 || review.policies.length > 0) && (
        <Row label="The store says">
          {review.notices.map((notice, index) => (
            <MerchantMarkdown key={index}>{notice}</MerchantMarkdown>
          ))}
          {review.summary !== null && <MerchantMarkdown>{review.summary}</MerchantMarkdown>}
          {review.policies.length > 0 && (
            <ul className="links">
              {review.policies.map(({ title, url }) => (
                <li key={url}>
                  <ExternalLink url={url}>{plainText(title, 120)}</ExternalLink>
                </li>
              ))}
            </ul>
          )}
        </Row>
      )}

      <Row label={isByText ? "Your text" : "Agent’s claim"}>
        <blockquote>
          <bdi>{plainText(request.reason)}</bdi>
        </blockquote>
        {isByText ? (
          <p className="note">BrowserNet picked this item for what you texted.</p>
        ) : (
          <p className="note">
            Written by the agent <bdi>{plainText(agent, 80)}</bdi>. BrowserNet has not checked it.
            {quote && ` The agent asked to spend at most ${money(request.maxTotal)}.`}
          </p>
        )}
      </Row>
    </>
  );
}
