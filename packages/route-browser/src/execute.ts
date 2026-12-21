import type { ExecuteHooks, ExecuteResult, Failure, InspectResult, Order } from "@browsernet/contracts";
import { describeChange, readOrder } from "./checkout.ts";
import { runOn } from "./page-script.ts";
import { findCardForm, holdsCard, observe, settle, typeCard } from "./payment.ts";
import type { CardForm, SettledSummary } from "./payment.ts";
import { fillPath } from "./profile.ts";
import { refusal } from "./quote.ts";
import type { CheckoutSession, View } from "./session.ts";
import { callHook, interruption, Stop } from "./stop.ts";

export interface CheckoutState {
  checkoutUrl: string;
  [key: string]: unknown;
}

const uncertain = (detail: string): ExecuteResult => ({ kind: "uncertain", detail });

const threeDs = (state: CheckoutState) => ({
  kind: "handoff" as const,
  handoff: {
    reason: "THREE_DS_REQUIRED" as const,
    message: "The card issuer wants the owner to confirm this payment on the shop's page.",
    continueUrl: state.checkoutUrl,
  },
});

const DECLINED: Failure = { code: "PAYMENT_DECLINED", message: "The card was declined, and the shop placed no order." };
const EXPIRED: Failure = { code: "NO_ORDER_FOUND", message: "The shop says that this checkout expired and no order was placed." };

function requireAllowed(session: CheckoutSession, form: CardForm): Extract<CardForm, { kind: "ready" }> {
  if (form.kind === "ready" && session.allows(form.origin)) return form;
  throw new Stop("PAYMENT_ORIGIN_NOT_ALLOWED", "The shop wants the card sent to a site that is not registered for it.", { observed: form.origin });
}

export async function executeCheckout(session: CheckoutSession, state: CheckoutState, hooks: ExecuteHooks): Promise<ExecuteResult> {
  const { ctx } = session;
  await session.open(state.checkoutUrl);
  const start = await session.nextStep(null);
  if (start.kind !== "payment") throw refusal(start, state.checkoutUrl);

  const before = await settle(session, { needEnabledButton: false });
  const form = await findCardForm(session, before);
  const seen = observe(session, before, form.origin);
  const credential = await callHook(() => hooks.authorizePayment(seen));
  const { fields } = requireAllowed(session, form);
  session.throwIfInterrupted();

  let typing: unknown;
  await callHook(() =>
    credential.use(async (card) => {
      // Kept apart from the credential's own errors, which have to reach core unchanged.
      await typeCard(session, fields, card).catch((error: unknown) => {
        typing = error;
      });
    }),
  );
  if (typing !== undefined) throw typing;
  ctx.note("browser.card_entered", { paymentOrigin: form.origin });

  const after = await settle(session, { needEnabledButton: true });
  const formNow = await findCardForm(session, after);
  const seenNow = observe(session, after, formNow.origin);
  if (formNow.kind === "ready" && !(await holdsCard(formNow))) {
    throw new Stop("CHECKOUT_UI_CHANGED", "The shop's card form was replaced after the card was entered.");
  }
  session.throwIfInterrupted();
  await callHook(() => hooks.commitSubmit(seenNow, state));

  // From here on core has recorded a submission, so every way out must say truthfully whether one happened.
  const notClicked = await clickPay(session, after, formNow);
  if (notClicked) {
    session.gate.seal();
    return session.gate.submissions === 0 ? { kind: "failed", failure: notClicked } : uncertain("The page sent the payment by itself.");
  }
  try {
    ctx.note("browser.pay_clicked");
    return await awaitOutcome(session, { document: after.summary.document, kind: start.kind }, state);
  } catch {
    return uncertain("BrowserNet lost sight of the page after paying.");
  }
}

const nothingSent = (code: Failure["code"], why: string): Failure => ({ code, message: `${why}, so BrowserNet did not pay. Nothing was sent.` });

/**
 * Clicks the pay button at most once. Returns null when the click happened or may have happened, and
 * otherwise why it did not. The network gate is open only while an attempt runs, so a reason together
 * with zero submissions proves that nothing was sent.
 */
async function clickPay(session: CheckoutSession, checked: SettledSummary, form: CardForm): Promise<Failure | null> {
  const { profile, ctx, timing, gate } = session;
  const deadline = performance.now() + timing.settleMs;
  let mayHaveClicked = false;
  try {
    requireAllowed(session, form);
    // A dialog or a disabled button prevents the click without using it up, so waiting for that to pass is
    // safe. The summary is compared again on every attempt. This loop must not use `until`, which gives up
    // on a slow attempt without stopping it: the attempt could click after this function has returned.
    while (performance.now() < deadline) {
      session.throwIfInterrupted();
      if (!(await holdsCard(form))) return nothingSent("CHECKOUT_UI_CHANGED", "The card form went away just before paying");
      const button = await session.findButton(profile.payment.submit).catch(() => null);
      session.throwIfInterrupted();
      if (button) {
        mayHaveClicked = true;
        gate.arm();
        const press = await session.press(button, checked.text);
        if (press.outcome === "pressed" || press.outcome === "unknown") return null;
        gate.seal();
        mayHaveClicked = false;
        if (press.outcome === "changed") return describeChange(checked.text, press.now, profile, ctx);
      }
      await session.dismissOverlays().catch(() => 0);
      await session.pause();
    }
    return nothingSent("CHECKOUT_UI_CHANGED", "The pay button stayed covered or disabled");
  } catch (error) {
    if (mayHaveClicked) return null;
    if (session.signal.aborted) return interruption(session.signal);
    if (error instanceof Stop) return error.failure;
    return nothingSent("INTERNAL", "The browser failed just before paying");
  }
}

async function orderOnPage(session: CheckoutSession): Promise<Order | null> {
  return readOrder(await runOn(session.page, { op: "order", profile: session.profile }), session.ctx.merchant, session.profile);
}

async function awaitOutcome(session: CheckoutSession, before: Pick<View, "document" | "kind">, state: CheckoutState): Promise<ExecuteResult> {
  const { timing } = session;
  let processingSince: number | null = null;
  const outcome = await session.until<ExecuteResult>(timing.outcomeMs, async () => {
    const view = await session.look();
    if (view.document === before.document && view.kind === before.kind) return null;
    switch (view.kind) {
      case "confirmed": {
        const order = await orderOnPage(session);
        return order ? { kind: "confirmed", order } : uncertain("The shop confirmed an order, but its details could not be read.");
      }
      case "declined":
        return { kind: "failed", failure: DECLINED };
      case "expired":
        return { kind: "failed", failure: EXPIRED };
      case "three_ds":
        return threeDs(state);
      case "processing":
        processingSince ??= performance.now();
        return performance.now() - processingSince >= timing.processingMs ? uncertain("The shop is still processing the payment.") : null;
      case null:
        if (view.broken) return uncertain("The connection to the shop dropped after paying.");
        return view.status >= 400 ? uncertain(`The shop answered the payment with HTTP status ${view.status}.`) : null;
      default:
        return uncertain(`The shop went back to its ${view.kind} step after paying, without saying what happened.`);
    }
  });
  return outcome ?? uncertain("The shop showed no result in time.");
}

export async function inspectCheckout(session: CheckoutSession, state: CheckoutState): Promise<InspectResult> {
  const { ctx } = session;
  if (ctx.order !== null) {
    // Shops drop a finished checkout, and a later cancellation only shows on the order's own page.
    const order = await latestOrder(session, ctx.order.id);
    return order ? { kind: "order", order } : { kind: "none", conclusive: false, detail: "The shop's order page could not be read." };
  }
  await session.open(state.checkoutUrl);
  const view = await session.nextStep(null);
  switch (view.kind) {
    case "confirmed": {
      const order = await orderOnPage(session);
      if (!order) return { kind: "none", conclusive: false, detail: "The shop confirmed an order, but its details could not be read." };
      const latest = await latestOrder(session, order.id).catch(() => null);
      if (!latest) ctx.note("browser.order_page_unreadable");
      return { kind: "order", order: latest ?? order };
    }
    case "declined":
      return { kind: "none", conclusive: true, failure: DECLINED, detail: DECLINED.message };
    case "expired":
      return { kind: "none", conclusive: true, failure: EXPIRED, detail: EXPIRED.message };
    case "three_ds":
      return threeDs(state);
    case null:
      return { kind: "none", conclusive: false, detail: `The shop's checkout page could not be read (HTTP status ${view.status}).` };
    default:
      return { kind: "none", conclusive: false, detail: `The shop shows its ${view.kind} step and no order.` };
  }
}

/** The order page is where later cancellations and refunds show up. */
async function latestOrder(session: CheckoutSession, orderId: string): Promise<Order | null> {
  await session.open(session.ctx.merchant.origin + fillPath(session.profile.paths.order, { orderId }));
  const latest = await session.until(session.timing.stepMs, () => orderOnPage(session));
  return latest?.id === orderId ? latest : null;
}
