import type { CardDetails, ObservedCheckout } from "@browsernet/contracts";
import type { Frame } from "playwright";
import { parseSummaryText, readLines, readTotals } from "./checkout.ts";
import { CardFieldSchema, ReadingSchema, runOn, shareForm } from "./page-script.ts";
import type { Handle, SummaryText } from "./page-script.ts";
import type { CheckoutProfile } from "./profile.ts";
import type { CheckoutSession } from "./session.ts";
import { Stop } from "./stop.ts";
import { safeOrigin } from "./text.ts";

/** The order summary after it stopped changing, together with the pay button it belongs to. */
export interface SettledSummary {
  button: Handle;
  /** The exact reading. The click is refused unless the page still reads like this. */
  text: string;
  summary: SummaryText;
}

export async function readSummary(session: CheckoutSession, button: Handle | null) {
  return ReadingSchema.parse(await runOn(button ?? session.page, { op: "summary", profile: session.profile }));
}

/**
 * Waits until nothing in the summary has changed for `quietMs` and no request that could change it is
 * running. A page that keeps a request open forever is accepted at the time limit if its summary was
 * quiet; a summary that keeps changing is not.
 */
export async function settle(session: CheckoutSession, options: { needEnabledButton: boolean }): Promise<SettledSummary> {
  const { timing, profile } = session;
  let latest: { button: Handle; text: string; since: number } | null = null;
  const quiet = () => latest !== null && performance.now() - latest.since >= timing.quietMs;
  await session.until(timing.settleMs, async () => {
    await session.dismissOverlays();
    const button = await session.findButton(profile.payment.submit);
    const reading = button && (await readSummary(session, button));
    if (!button || !reading || (options.needEnabledButton && !reading.enabled)) {
      latest = null;
      return null;
    }
    latest = { button, text: reading.text, since: latest?.text === reading.text ? latest.since : performance.now() };
    return quiet() && !session.requestsPending ? true : null;
  });
  // The assignments happen in the callback, where the compiler does not follow them.
  const settled = latest as { button: Handle; text: string } | null;
  if (!settled || !quiet()) {
    throw new Stop("CHECKOUT_UI_CHANGED", "The shop's payment page never settled on a total and a working pay button.");
  }
  return { button: settled.button, text: settled.text, summary: parseSummaryText(settled.text) };
}

type CardFieldName = keyof CheckoutProfile["payment"]["fields"];

/** Where a card typed into the page would go. */
export type CardForm =
  | { kind: "ready"; origin: string; fields: Record<CardFieldName, Handle> }
  /** The card frame was stopped on its way to an origin that is not registered. */
  | { kind: "blocked"; origin: string };

async function fieldsIn(session: CheckoutSession, frame: Frame): Promise<Record<CardFieldName, Handle> | null> {
  const { fields } = session.profile.payment;
  const [number, expiry, cvc, name, postalCode] = [
    await session.findField(frame, fields.number),
    await session.findField(frame, fields.expiry),
    await session.findField(frame, fields.cvc),
    await session.findField(frame, fields.name),
    await session.findField(frame, fields.postalCode),
  ];
  return number && expiry && cvc && name && postalCode ? { number, expiry, cvc, name, postalCode } : null;
}

function inlineOrigin(target: SummaryText["target"]): string {
  const action = target?.action;
  if (target?.method !== "post" || !action || !URL.canParse(action) || !new URL(action).protocol.startsWith("http")) {
    throw new Stop("CHECKOUT_UI_CHANGED", "BrowserNet cannot tell where the shop's payment form sends the card.");
  }
  return new URL(action).origin;
}

async function blockedFrame(session: CheckoutSession): Promise<CardForm | null> {
  const { page, profile } = session;
  const titled = page.locator("iframe").and(page.getByTitle(profile.payment.frameTitle, { exact: true }));
  for (const element of await titled.elementHandles()) {
    const frame = await element.contentFrame();
    if (!frame || !session.isBroken(frame)) continue;
    const source = await element.evaluate((node) => (node instanceof HTMLIFrameElement ? node.src : ""));
    const origin = session.blockedOrigin(frame) ?? (URL.canParse(source) ? new URL(source).origin : null);
    if (origin === null) return null;
    if (session.allows(origin)) throw new Stop("MERCHANT_ERROR", "The shop's card form did not load.");
    return { kind: "blocked", origin: safeOrigin(origin) };
  }
  return null;
}

/**
 * Finds the one form that holds the card fields, and the origin that will receive the card. The origin
 * comes from the document that the fields are in, and the handles stay bound to that document: if the
 * frame goes somewhere else, typing fails instead of following it.
 */
export async function findCardForm(session: CheckoutSession, settled: SettledSummary): Promise<CardForm> {
  const { page, profile, timing } = session;
  const found = await session.until(timing.stepMs, async (): Promise<CardForm | null> => {
    const holders: { frame: Frame; number: Handle }[] = [];
    for (const frame of page.frames()) {
      if (session.isBroken(frame)) continue;
      const number = await session.findField(frame, profile.payment.fields.number);
      if (number) holders.push({ frame, number });
    }
    const [holder, ...others] = holders;
    if (others.length > 0) throw new Stop("CHECKOUT_UI_CHANGED", "The shop shows more than one card form.");
    if (!holder) return blockedFrame(session);

    const fields = await fieldsIn(session, holder.frame);
    if (!fields) return null;
    if (holder.frame !== page.mainFrame()) {
      const { origin } = CardFieldSchema.parse(await runOn(fields.number, { op: "field" }));
      return origin.startsWith("http") ? { kind: "ready", origin: safeOrigin(origin), fields } : null;
    }
    if (!(await shareForm(fields.number, settled.button))) {
      throw new Stop("CHECKOUT_UI_CHANGED", "The shop's card fields and pay button are not in the same form.");
    }
    return { kind: "ready", origin: safeOrigin(inlineOrigin(settled.summary.target)), fields };
  });
  if (!found) throw new Stop("CHECKOUT_UI_CHANGED", "The shop's card form is missing or incomplete.");
  return found;
}

/** Whether the card is still where it was typed. A handle stops working when its document goes away. */
export async function holdsCard(form: CardForm): Promise<boolean> {
  if (form.kind !== "ready") return false;
  try {
    return CardFieldSchema.parse(await runOn(form.fields.number, { op: "field" })).filled;
  } catch {
    return false;
  }
}

/** Only ever called inside `CredentialHandle.use`. Its errors never carry what was typed. */
export async function typeCard(session: CheckoutSession, fields: Record<CardFieldName, Handle>, card: CardDetails): Promise<void> {
  const { expiryFormat, fields: names } = session.profile.payment;
  const year = String(card.expYear);
  const expiry = expiryFormat
    .replace("MM", String(card.expMonth).padStart(2, "0"))
    .replace(/YYYY|YY/, (token) => year.slice(-token.length));
  const values: [CardFieldName, string][] = [
    ["number", card.number.reveal()],
    ["expiry", expiry],
    ["cvc", card.cvc.reveal()],
    ["name", card.name],
    ["postalCode", card.postalCode],
  ];
  for (const [name, value] of values) {
    session.throwIfInterrupted();
    let accepted: unknown;
    try {
      accepted = await runOn(fields[name], { op: "set", value });
    } catch {
      accepted = false;
    }
    if (accepted !== true) throw new Stop("CHECKOUT_UI_CHANGED", `The shop's "${names[name].label}" field went away or did not take its value.`);
  }
}

export function observe(session: CheckoutSession, settled: SettledSummary, paymentOrigin: string): ObservedCheckout {
  const { currency } = session.ctx.merchant;
  return {
    merchantOrigin: settled.summary.origin,
    paymentOrigin,
    lines: readLines(settled.summary, session.profile, session.ctx),
    totals: readTotals(settled.summary, session.profile, currency),
    currency,
  };
}
