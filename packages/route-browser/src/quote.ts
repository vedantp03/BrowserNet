import { totalsAddUp } from "@browsernet/contracts";
import type { QuoteResult } from "@browsernet/contracts";
import { parseSummaryText, readLines, readTotals, showsDeliveryPrice } from "./checkout.ts";
import { OptionSchema, runOn } from "./page-script.ts";
import type { Handle } from "./page-script.ts";
import { readSummary, settle } from "./payment.ts";
import { fillPath, matchesPath } from "./profile.ts";
import type { StepKind } from "./profile.ts";
import type { CheckoutSession, View } from "./session.ts";
import { Stop } from "./stop.ts";
import { priceInLabel } from "./text.ts";

/** Why a page that is not the expected step ends the checkout, before anything was paid. */
export function refusal(view: View, continueUrl?: string): Stop {
  const carryOn = continueUrl === undefined ? {} : { continueUrl };
  switch (view.kind) {
    case "login":
      return new Stop("LOGIN_REQUIRED", "The shop wants the buyer to sign in before checking out.", carryOn);
    case "challenge":
      return new Stop("BOT_CHALLENGE", "The shop wants proof that a person is checking out.", carryOn);
    case "out_of_stock":
      return new Stop("OUT_OF_STOCK", "The shop says that this item is out of stock.");
    case "expired":
      return new Stop("QUOTE_EXPIRED", "The shop's checkout expired before anything was paid.");
    case "confirmed":
    case "processing":
      return new Stop("MERCHANT_ERROR", "The shop shows a payment on this checkout that BrowserNet did not make.");
    default:
      break;
  }
  if (view.status === 403) return new Stop("AGENT_REFUSED", "The shop refuses requests from shopping agents.");
  if (view.broken) return new Stop("MERCHANT_ERROR", "The connection to the shop failed.");
  if (view.status >= 400) return new Stop("MERCHANT_ERROR", `The shop answered with HTTP status ${view.status}.`);
  return new Stop("CHECKOUT_UI_CHANGED", "The shop shows a different checkout step than expected.");
}

async function fillContact(session: CheckoutSession): Promise<void> {
  const { fields } = session.profile.contact;
  const { buyer } = session.ctx;
  // The country comes first because shops change the address fields to suit it.
  await session.fill(fields.country, buyer.address.country);
  await session.fill(fields.email, buyer.email);
  await session.fill(fields.firstName, buyer.firstName);
  await session.fill(fields.lastName, buyer.lastName);
  await session.fill(fields.phone, buyer.phone);
  await session.fill(fields.line1, buyer.address.line1);
  await session.fill(fields.line2, buyer.address.line2);
  await session.fill(fields.city, buyer.address.city);
  await session.fill(fields.region, buyer.address.region);
  await session.fill(fields.postalCode, buyer.address.postalCode);
}

/** Keeps a delivery option whose price is already in the total. Otherwise picks the cheapest one. */
async function chooseDelivery(session: CheckoutSession): Promise<void> {
  const { profile, timing, ctx } = session;
  const chosen = await session.until(timing.stepMs, async () => {
    const summary = parseSummaryText((await readSummary(session, null)).text);
    const group = session.page.getByRole("group", { name: profile.shipping.group, exact: true });
    const options: { radio: Handle; checked: boolean; price: number | null }[] = [];
    for (const radio of await group.getByRole("radio").filter({ visible: true }).elementHandles()) {
      const option = OptionSchema.parse(await runOn(radio, { op: "option" }));
      if (option.enabled) options.push({ radio, checked: option.checked, price: priceInLabel(option.text, ctx.merchant.currency) });
    }
    if (options.length === 0) return null;
    if (options.some((option) => option.checked) && showsDeliveryPrice(summary, profile, ctx.merchant.currency)) return true;

    let cheapest: { radio: Handle; price: number } | null = null;
    for (const { radio, price } of options) {
      if (price === null) throw new Stop("CHECKOUT_UI_CHANGED", "The shop shows a delivery option without a readable price.");
      if (cheapest === null || price < cheapest.price) cheapest = { radio, price };
    }
    return cheapest && (await runOn(cheapest.radio, { op: "choose" })) === true ? true : null;
  });
  if (!chosen) throw new Stop("CHECKOUT_UI_CHANGED", "The shop's delivery options are missing or cannot be chosen.");
}

export async function quoteCheckout(session: CheckoutSession): Promise<QuoteResult> {
  const { ctx, profile, timing } = session;
  const { merchant, request } = ctx;

  let view = await session.open(merchant.origin + fillPath(profile.paths.product, { sku: request.sku }));
  if (view.kind !== null || view.broken || view.status >= 400) throw refusal(view);
  await session.fill(profile.product.quantity, String(request.quantity));
  await session.pressButton(profile.product.addToCart);
  view = await session.nextStep(view);

  const done = new Set<StepKind>();
  while (view.kind !== "payment") {
    if (view.kind !== "contact" && view.kind !== "shipping") throw refusal(view, currentCheckout(session) ?? undefined);
    if (done.has(view.kind)) throw new Stop("CHECKOUT_UI_CHANGED", `The shop did not accept the details for its ${view.kind} step.`);
    done.add(view.kind);
    ctx.note("browser.step", { step: view.kind });
    if (view.kind === "contact") {
      await fillContact(session);
      await session.pressButton(profile.contact.next);
    } else {
      await chooseDelivery(session);
      await session.pressButton(profile.shipping.next);
    }
    view = await session.nextStep(view);
  }
  ctx.note("browser.step", { step: "payment" });

  // Reading stops here. Another visit would count as a second look, and some shops change the price then.
  const { summary } = await settle(session, { needEnabledButton: false });
  const checkoutUrl = currentCheckout(session);
  if (!checkoutUrl) throw new Stop("CHECKOUT_UI_CHANGED", "The shop's checkout moved to an address that BrowserNet does not know.");
  const lines = readLines(summary, profile, ctx);
  const totals = readTotals(summary, profile, merchant.currency);
  if (!totalsAddUp(totals)) throw new Stop("CHECKOUT_UI_CHANGED", "The shop's total does not equal the amounts it lists.");

  const now = Date.now();
  return {
    kind: "quoted",
    quote: {
      merchantId: merchant.id,
      merchantOrigin: summary.origin,
      route: "browser",
      lines,
      totals,
      currency: merchant.currency,
      quotedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + timing.quoteTtlMs).toISOString(),
    },
    routeState: { checkoutUrl },
  };
}

function currentCheckout(session: CheckoutSession): string | null {
  const current = session.page.url();
  if (!URL.canParse(current)) return null;
  const url = new URL(current);
  url.hash = "";
  return url.origin === session.ctx.merchant.origin && matchesPath(session.profile.paths.checkout, url.pathname) ? url.href : null;
}
