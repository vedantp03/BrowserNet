import { type Caution, formatMoney, isPlayMoney, type Purchase } from "@browsernet/contracts";
import type { Search } from "./read.ts";

const MAX_NOTICES = 3;

/**
 * One line of a store's or an agent's words. Without addresses, because phones turn them into links. The
 * replacements keep a text in the alphabet that fits twice as much into one message.
 */
export function theirWords(text: string, maxLength: number): string {
  const line = text
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/[‘’‚]/g, "'")
    .replace(/[“”„]/g, '"')
    .replace(/[\u2010-\u2015]/g, "-")
    .replaceAll("…", "...")
    .replaceAll("×", "x")
    .replace(/\s+/g, " ")
    .trim();
  return line.length <= maxLength ? line : `${line.slice(0, maxLength - 3).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}...`;
}

/** Their words as a sentence, so that ours can follow. */
function theirSentence(text: string, maxLength: number): string {
  const words = theirWords(text, maxLength);
  return words === "" || /[.!?]["')]?$/.test(words) ? words : `${words}.`;
}

const storeOf = (purchase: Purchase): string => theirWords(purchase.merchantName, 60);

export function itemOf({ quote }: Purchase): string {
  const [first, ...rest] = quote?.lines ?? [];
  if (first === undefined) return "your item";
  return `${first.quantity > 1 ? `${first.quantity} x ` : ""}${theirWords(first.title, 100)}${rest.length > 0 ? ` and ${rest.length} more` : ""}`;
}

function cautionText(caution: Caution): string {
  switch (caution.code) {
    case "SECONDHAND":
      return "This one is used.";
    case "PLAY_MONEY":
      return "This is play money: a YES buys nothing real.";
    case "MERCHANT_ASKS_MORE":
      return "The store may ask you for more on its page, so the total can still change there.";
    case "MERCHANT_CANCELS_ORDERS":
      return `Careful: this store cancelled ${caution.cancelled} of your last ${caution.orders} orders there.`;
    case "SIMILAR_PURCHASE":
      if (caution.state === "confirmed") return "Careful: you already bought this there.";
      return caution.state === "handed_off" || caution.state === "submitted" ? "Careful: you may already have paid for this there." : "Careful: another purchase of this is already under way.";
  }
}

export interface QuestionContext {
  /** Who asks, when it is one of the owner's agents. Null for what the owner searched for by text. */
  agent: string | null;
  options: { name: string; label: string }[];
  hasChoices: boolean;
  limit: number | undefined;
  /** What the owner can reply besides YES and NO. */
  also: "rules" | "helper" | null;
}

/** Everything that the owner's YES would cover. */
export function questionText(purchase: Purchase, { agent, options, hasChoices, limit, also }: QuestionContext): string {
  const { quote, review, cautions } = purchase;
  if (quote === null) throw new Error("There is nothing to ask about without a quote");
  const { totals, currency } = quote;
  const money = (amount: number): string => formatMoney(amount, currency);
  const parts = [`item ${money(totals.subtotal)}`, totals.shipping === 0 ? "free delivery" : `delivery ${money(totals.shipping)}`, `tax ${money(totals.tax)}`, ...(totals.discount > 0 ? [`discount -${money(totals.discount)}`] : [])];
  const notices = review?.notices ?? [];
  return [
    ...(agent === null ? [] : [`${theirWords(agent, 60)} wants to buy this for you:`]),
    itemOf(purchase),
    ...(options.length > 0 ? [options.map(({ name, label }) => `${theirWords(name, 40)}: ${theirWords(label, 60)}`).join(", ")] : []),
    `${money(totals.total)} from ${storeOf(purchase)} (${parts.join(", ")})`,
    ...(limit !== undefined && totals.total > limit ? [`With delivery and tax, that is over your ${money(limit)}.`] : []),
    ...(review?.shipTo ? [`To ${theirWords(review.shipTo, 200)}`] : []),
    ...cautions.map(cautionText),
    ...notices.slice(0, MAX_NOTICES).map((notice) => `The store says: ${theirWords(notice, 300)}`),
    ...(notices.length > MAX_NOTICES ? ["The store says more on its page."] : []),
    ...(review?.productUrl ? [review.productUrl] : []),
    `Buy it? Reply ${also === "rules" ? "YES, NO or CHEAPER" : also === "helper" ? "YES or NO, or say what you want instead" : "YES or NO"}.${hasChoices ? " Reply OPTIONS for other sizes, colors and so on." : ""}`,
  ].join("\n");
}

/** Short, because the owner has already had the whole question. */
export function reminderText(purchase: Purchase): string {
  const { quote } = purchase;
  return `${itemOf(purchase)} for ${quote === null ? "an unknown price" : formatMoney(quote.totals.total, quote.currency)} is still waiting for your YES or NO.`;
}

/**
 * What the owner's agent says. It reads what stores write, so it could be talked into anything: its name
 * stands in front, and links only ever come from BrowserNet.
 */
export function helperText(name: string, text: string): string {
  const lines = text
    .replace(/\[([^\]\n]*)\]\([^)\s]*\)/g, "$1")
    .replace(/(\*\*|__|`)/g, "")
    .split(/\r?\n/)
    .map((line) => theirWords(line, 1_000))
    .filter((line) => line !== "");
  const whole = lines.join("\n");
  return whole === "" ? "" : `${name}: ${whole.length <= 1_200 ? whole : `${whole.slice(0, 1_197).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}...`}`;
}

/** Tells the owner's agent what it cannot see: which purchase the owner is being asked about. */
export function helperContext(purchase: Purchase, isTheirs: boolean): string {
  const total = purchase.quote === null ? "" : `, ${formatMoney(purchase.quote.totals.total, purchase.quote.currency)}`;
  return isTheirs
    ? `[BrowserNet: the owner is being asked YES or NO about your purchase ${purchase.id} (${JSON.stringify(itemOf(purchase))}${total}).]`
    : `[BrowserNet: the owner is being asked YES or NO about something that another agent requested (${JSON.stringify(itemOf(purchase))}${total}). You cannot change that one.]`;
}

export interface News {
  /** The same news about the same purchase always has the same key, and is told once. */
  key: string;
  text: string;
}

/** What the owner should hear about a purchase in its current state, oldest first. */
export function newsOf(purchase: Purchase): News[] {
  const { state, order, handoff, failure, approval } = purchase;
  const store = storeOf(purchase);
  const item = itemOf(purchase);
  const news: News[] = [];

  if (state === "handed_off" && handoff !== null) {
    const link = handoff.continueUrl;
    if (handoff.reason === "OWNER_PAYMENT" && link !== undefined && approval !== null) {
      const total = formatMoney(approval.total, approval.currency);
      const button = new URL(link).hostname === "shop.app" ? " The button there is called Approve, and it charges your card." : "";
      news.push({ key: "pay", text: `Pay ${total} for ${item} here:\n${link}\nOnly pay if the page shows ${total}.${button} I will text you when the order is in.` });
    } else if (handoff.reason === "CHECKOUT_OVER") {
      news.push({ key: "checkout_over", text: `The payment page for ${item} is gone, and I see no order yet. If you paid, look at it in your console. If not, nothing was bought.` });
    } else {
      news.push({ key: `handoff:${handoff.reason}`, text: `${item} from ${store} needs you. ${theirSentence(handoff.message, 300)}${link === undefined ? "" : `\n${link}`}` });
    }
  }
  // Without the owner's yes, a failure is not news: they never decided on it.
  if (state === "failed" && approval !== null && failure !== null) {
    news.push({ key: "failed", text: `Nothing was bought. ${item} from ${store}: ${theirSentence(failure.message, 300)} Text me what you want to see a new price.` });
  }
  if (order !== null) {
    const label = theirWords(order.label ?? order.id, 60);
    const total = formatMoney(order.total, order.currency);
    if (isPlayMoney(purchase)) return [{ key: "ordered", text: `Done with play money: ${item} from ${store} for ${total}. The store got no order, so nothing was really bought.` }];
    if (state === "confirmed" || state === "cancelled") {
      const other = approval !== null && (approval.total !== order.total || approval.currency !== order.currency) ? ` That is not the ${formatMoney(approval.total, approval.currency)} you said yes to.` : "";
      news.push({ key: "ordered", text: `Ordered: ${item} from ${store} for ${total}, order ${label}.${other} I will text you if anything changes.` });
    }
    if (order.shipment !== undefined && state === "confirmed") {
      const { status, carrier, trackingUrl } = order.shipment;
      const what = { shipped: "is on its way", delivered: "was delivered", problem: "has a delivery problem" }[status];
      news.push({ key: `shipment:${status}`, text: `${item} from ${store} ${what}${carrier === undefined ? "" : ` (${theirWords(carrier, 40)})`}.${trackingUrl === undefined ? "" : `\n${trackingUrl}`}` });
    }
    if (state === "cancelled") {
      const reason = order.cancelReason === undefined ? "It gave no reason." : `Its reason: ${theirSentence(order.cancelReason, 200)}`;
      const money = order.refunded > 0 ? `It refunded ${formatMoney(order.refunded, order.currency)}.` : "I see no refund yet, and will text you when there is one.";
      news.push({ key: "cancelled", text: `${store} cancelled your order ${label} for ${item}. ${reason} ${money}` });
    }
    if (order.refunded > 0) news.push({ key: `refunded:${order.refunded}`, text: `${store} refunded ${formatMoney(order.refunded, order.currency)} of order ${label}.` });
  }
  return news;
}

export function searchText({ query, minPrice, maxPrice }: Search, currency: string): string {
  const money = (amount: number): string => formatMoney(amount, currency);
  const range = minPrice !== undefined && maxPrice !== undefined ? ` from ${money(minPrice)} to ${money(maxPrice)}` : maxPrice !== undefined ? ` up to ${money(maxPrice)}` : minPrice !== undefined ? ` from ${money(minPrice)}` : "";
  return `"${theirWords(query, 100)}"${range}`;
}

export const nothingFor = (search: Search, currency: string): string => `I found nothing for ${searchText(search, currency)}. Reply YES or NO for the one I showed you, or try other words.`;

/** An agent asked for the item, and it does not hear what the owner texts apart from a yes or a no. */
export const tellTheAgent = (agent: string): string => `${theirWords(agent, 60)} asked for this one, so tell ${theirWords(agent, 60)} what you want instead. Here, reply YES to buy it or NO to turn it down.`;

export const helpWith = (name: string): string => `Text what you want in your own words, and ${name} looks for it. I send you the full price, and nothing is bought before your YES. NO turns it down, DONE ends everything that is open, STOP ends all texts from me.`;

/** What follows once the owner knows that their agent did not answer. */
const AFTER_TROUBLE = {
  /** BrowserNet answers by its own rules. */
  rules: " I answer this one myself, and I only know simple words.",
  /** Nobody can answer it now. */
  again: " Text me again what you want.",
  /** The agent had already found something, and the owner is about to be asked about it. */
  found: "",
} as const;

export const helperTrouble = (name: string, reason: string, then: keyof typeof AFTER_TROUBLE): string => `${name} did not answer. ${reason}${AFTER_TROUBLE[then]}`;

export const SAY = {
  help: "Text me what you want, such as: quiet wireless keyboard under $70. I send you one item with its full price. YES buys it, NO shows the next one, CHEAPER looks for a lower price, DONE ends the search. You can also say more about it, such as: in blue. I only buy after your YES.",
  unclear: "I only understand plain answers. Reply YES to buy it, NO to see the next one or CHEAPER for a lower price, or text a full new search such as: quiet wireless keyboard under $70.",
  question: "I cannot answer questions about an item. The store's page has the details. Reply YES to buy it, NO to see the next one or CHEAPER for a lower price.",
  unclearForAgent: "I only understand plain answers. Reply YES to buy it or NO to turn it down.",
  thanks: "Any time. Text me whenever you want something.",
  noneCheaper: "I found nothing cheaper. Reply YES or NO for the one I showed you, or try other words.",
  empty: "What should I look for? Text me the item, such as: wireless keyboard under $70.",
  nothingAsked: "There is nothing to answer right now. Text me what you want, or HELP.",
  stillLooking: "I am still getting a price. Text DONE to stop.",
  done: "OK, I stopped looking. Text me whenever you want something.",
  stopped: "OK, I will not text you again until you text START. Your orders are still followed in your console.",
  started: "I am back. Text me what you want, or HELP.",
  muted: "You told me to stop. Text START to use me again.",
  noOptions: "This one comes in no other options.",
  turnedDown: "OK, I turned it down.",
  expired: "Time ran out on that offer, so nothing was bought. Text me again if you still want it.",
  noPrice: "I could not get a final price for any of these. Try other words, or try again later.",
  tooMany: "That is a lot of prices for one hour. Try again a little later.",
  onlyText: "I can only read words. Please type it.",
  cardNumber: "Please never text a card number. I removed it, and I never need one: you pay on the store's own page.",
  trouble: "Something went wrong on my side. Look in your console to see where things stand.",
} as const;
