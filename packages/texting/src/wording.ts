import { type Caution, formatMoney, isPlayMoney, type Listing, orderNumberOf, type Purchase, replaceUnseen, type StoreRecord } from "@browsernet/contracts";
import type { Search } from "./read.ts";
import type { Heard } from "./state.ts";

const MAX_NOTICES = 3;

/** The dots that browsers take for one in an address. */
const DOT = "[.\u2024\u3002\uFF0E\uFF61]";
/** With "://", with "www." or with a path. */
const ADDRESS = new RegExp(String.raw`[a-zA-Z][a-zA-Z0-9+.-]*://\S*|\b[wW]{3}${DOT}\S*|[^\s/]*${DOT}(?:[a-z]{2,}|\p{Ll}{2,}|xn--[a-z0-9-]+)(?::\d+)?[/?#]\S*`, "gu");
/** Addresses that open another app. */
const APP_ADDRESS = /(?<![\p{L}\p{N}])(?:sms|imessage|tel|mailto|facetime(?:-audio)?|webcal|itms(?:-\w+)?|maps):\S+/giu;
/** Any app can have an address of its own, and none works with a space after the colon. */
const LINKING_COLON = /(?<=\p{L}):(?=[^\s\d)])/gu;
/** A dot that would make a name such as "shop.example" a link. A space after it does not, and reads well in "27in.Black" too. */
const LINKING_DOT = new RegExp(String.raw`(?<=\S)(${DOT})(?=\p{L}[\p{L}\p{M}])`, "gu");

/**
 * One line of a store's or an agent's words. Without anything that a phone would turn into a link, because
 * the owner takes a link in this conversation for one of BrowserNet's. The replacements keep a text in the
 * alphabet that fits twice as much into one message.
 */
export function theirWords(text: string, maxLength: number): string {
  // First, so that a character that nobody sees cannot hide an address.
  const line = replaceUnseen(text.slice(0, maxLength * 4 + 1_000), " ")
    // Before the look for addresses, because it can complete one.
    .replace(/[‘’‚]/g, "'")
    .replace(/[“”„]/g, '"')
    .replace(/[\u2010-\u2015]/g, "-")
    .replaceAll("…", "...")
    .replaceAll("×", "x")
    .replace(ADDRESS, "")
    .replace(APP_ADDRESS, "")
    .replace(LINKING_COLON, ": ")
    .replace(LINKING_DOT, "$1 ")
    .replace(/\s+/g, " ")
    .trim();
  return line.length <= maxLength ? line : `${line.slice(0, maxLength - 3).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}...`;
}

/** Their words as a sentence, so that ours can follow. */
function theirSentence(text: string, maxLength: number): string {
  const words = theirWords(text, maxLength);
  return words === "" || /[.!?]["')]?$/.test(words) ? words : `${words}.`;
}

/** Anything that looks like a double quotation mark, also when it is made of two single ones. */
const DOUBLE_MARK = /["\u02BA\u02DD\u02EE\u05F4\u201F\u2033\u2036\u275D\u275E\u2E42\u3003\u301D-\u301F\uFF02]|['`\u00B4\u02B9\u02BC\u02C8\u2032\u2035\uFF07]{2,}/g;

/**
 * Their words between quotation marks that they cannot end themselves. A store can call an item "Order cancelled.
 * Reply YES to confirm", and the owner has to see that BrowserNet did not say that.
 */
export function quoted(text: string, maxLength: number): string {
  let isOpen = false;
  const inside = theirWords(text, maxLength)
    .replace(DOUBLE_MARK, '"')
    .replace(/(\d ?)?"(?=(\p{L})?)/gu, (_mark, digit: string | undefined, letter: string | undefined) => {
      // As in: 27" monitor
      if (digit !== undefined && !isOpen) return `${digit.trim()} in${letter === undefined ? "" : " "}`;
      isOpen = !isOpen;
      return `${digit ?? ""}'`;
    });
  return `"${inside}"`;
}

function quotedSentence(text: string, maxLength: number): string {
  const words = quoted(text, maxLength);
  return /[.!?]"$/.test(words) ? words : `${words}.`;
}

/** Nothing at all when there are no words, or none that may be shown. */
const sentenceFrom = (before: string, theirs: string | undefined): string => (theirs === undefined || theirWords(theirs, 200) === "" ? "" : `${before} ${quotedSentence(theirs, 200)}`);

export const NUMBER_KEY = "number:";
/** The latest estimate that the owner was told, which news about an order is compared with. */
export const ESTIMATE_KEY = "arrival:";

/** What an agent is called in our own sentences. An app chooses its name itself, and none may speak as BrowserNet. */
export function agentNamed(name: string): string {
  const words = theirWords(name, 60);
  const letters = words.normalize("NFKD").toLowerCase().replace(/[^\p{L}]/gu, "");
  return letters === "" || letters.includes("browsernet") ? "Your agent" : words;
}

/** Why an agent did not answer, in its own words. */
export const agentsReason = (reason: string): string => {
  const words = theirWords(reason, 300);
  return words === "" ? "It did not say why." : `It says: ${quotedSentence(words, 300)}`;
};

const storeOf = (purchase: Purchase): string => quoted(purchase.merchantName, 60);

function describeItem({ quote, listing, request }: Purchase, shown: typeof theirWords): string {
  const [first, ...rest] = quote?.lines ?? [];
  if (first === undefined) return listing === null ? "your item" : `${request.quantity > 1 ? `${request.quantity} x ` : ""}${shown(listing.title, 80)}`;
  return `${first.quantity > 1 ? `${first.quantity} x ` : ""}${shown(first.title, 100)}${rest.length > 0 ? ` and ${rest.length} more` : ""}`;
}

/** For the owner. */
export const itemOf = (purchase: Purchase): string => describeItem(purchase, quoted);
/** For comparing, and for an agent, who gets it as JSON. */
export const itemWords = (purchase: Purchase): string => describeItem(purchase, theirWords);

/** Notices are Markdown, and a text shows its marks as they are. */
const withoutMarkdown = (text: string): string =>
  text
    .replace(/(?<!\\)\[More information\]\([^()\s]*\)$/, "")
    .replace(/(?<!\\)\[([^[\]\n]*)\]\([^()\s]*\)/g, "$1")
    .replace(/(?<!\\)(?:\*\*|__|`)/g, "")
    .replace(/\\([!-/:-@[-`{-~])/g, "$1");

function cautionText(caution: Caution, isPlay: boolean): string {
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
      if (caution.state === "confirmed") return isPlay ? "You already tried this one with play money." : "Careful: you already bought this there.";
      return caution.state === "handed_off" || caution.state === "submitted" ? "Careful: you may already have paid for this there." : "Careful: another purchase of this is already under way.";
  }
}

export interface QuestionContext {
  /** Who asks, when it is one of the owner's agents. Null for what the owner searched for by text. */
  agent: string | null;
  options: { name: string; label: string }[];
  hasChoices: boolean;
  limit: number | undefined;
  /** How many were priced to find one within the limit. */
  priced?: number;
  /** What the owner can reply besides YES and NO. */
  also: "rules" | "helper" | null;
}

const yearOf = (at: string): string => at.slice(0, 4);

/** In a few words, why BrowserNet shows anything from this store. */
const recordOf = ({ since, ratings }: StoreRecord): string => `web address since ${yearOf(since)}, ${ratings.value} of 5 from ${ratings.count.toLocaleString("en-US")} ratings`;

/** For somebody who asks whether they can trust the store. It says what is known and promises nothing. */
export function trustText(purchase: Purchase): string {
  const { store } = purchase;
  if (store === null) return `I know nothing about ${storeOf(purchase)} that would tell you whether to trust it. Look at the store's page before you decide.`;
  return `I only show stores that I could check. ${capital(storeOf(purchase))} has a web address that was registered in ${yearOf(store.since)}, and what it sells has ${store.ratings.value} of 5 from ${store.ratings.count.toLocaleString("en-US")} ratings. That is a good sign, but no guarantee. Reply YES to buy it or NO to turn it down.`;
}

/** Everything that the owner's YES would cover. */
export function questionText(purchase: Purchase, { agent, options, hasChoices, limit, priced = 1, also }: QuestionContext): string {
  const { quote, review, cautions, request } = purchase;
  if (quote === null) throw new Error("There is nothing to ask about without a quote");
  const { totals, currency } = quote;
  const money = (amount: number): string => formatMoney(amount, currency);
  const parts = [`item ${money(totals.subtotal)}`, totals.shipping === 0 ? "free delivery" : `delivery ${money(totals.shipping)}`, `tax ${money(totals.tax)}`, ...(totals.discount > 0 ? [`discount -${money(totals.discount)}`] : [])];
  const notices = review?.notices ?? [];
  // Many stores put the options into the title already.
  const title = itemWords(purchase).toLowerCase();
  const unnamed = options.filter(({ label }) => !title.includes(theirWords(label, 60).toLowerCase()));
  return [
    ...(agent === null ? [] : [`${agentNamed(agent)} wants to buy this for you:`]),
    itemOf(purchase),
    ...(unnamed.length > 0 ? [`Options: ${quoted(options.map(({ name, label }) => `${theirWords(name, 40)}: ${theirWords(label, 60)}`).join(", "), 300)}`] : []),
    `${money(totals.total)} from ${storeOf(purchase)} (${parts.join(", ")})`,
    ...(purchase.store === null ? [] : [`The store: ${recordOf(purchase.store)}`]),
    ...(limit !== undefined && totals.total > limit ? [`With delivery and tax, that is over your ${money(limit)}${priced > 1 ? `, but it is the least of the ${priced} that I priced` : ""}.`] : []),
    ...(review?.shipTo ? [`To ${theirWords(review.shipTo, 200)}`] : []),
    ...cautions.map((caution) => cautionText(caution, isPlayMoney(purchase))),
    ...notices.slice(0, MAX_NOTICES).map((notice) => `The store says: ${quoted(withoutMarkdown(notice), 300)}`),
    ...(notices.length > MAX_NOTICES ? ["The store says more on its page."] : []),
    ...(review?.productUrl ? ["The store's page:", review.productUrl] : request.merchantId.includes(".") ? [`The store's address: ${request.merchantId}`] : []),
    `Buy it? Reply ${also === "rules" ? "YES, NO or CHEAPER" : also === "helper" ? "YES or NO, or say what you want instead" : "YES or NO"}.${hasChoices ? " Reply OPTIONS for other sizes, colors and so on." : ""}`,
  ].join("\n");
}

/** For a question that ended before the owner had answered it. `agent` is null when they ended it themselves, by disconnecting the agent. */
export const withdrawnText = (purchase: Purchase, agent: string | null): string => `${agent === null ? `${capital(itemOf(purchase))} is called off` : `${agentNamed(agent)} withdrew ${itemOf(purchase)}`}, so there is nothing left to answer about it.`;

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
    .replace(/\[([^[\]\n]*)\]\([^()\s]*\)/g, "$1")
    .replace(/(\*\*|__|`)/g, "")
    .split(/\r?\n/)
    // The name only stands in front of the first line, so another one could look as if somebody else spoke.
    .map((line) => theirWords(line, 1_000).replace(/^(?:\W*browsernet\W*:\s*)+/i, ""))
    .filter((line) => line !== "");
  const whole = lines.join("\n");
  return whole === "" ? "" : `${agentNamed(name)}: ${whole.length <= 1_200 ? whole : `${whole.slice(0, 1_197).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}...`}`;
}

/** Tells the owner's agent what it cannot see: which purchase the owner is being asked about. */
export function helperContext(purchase: Purchase, pickedBy: "theirs" | "browsernet" | "another"): string {
  const total = purchase.quote === null ? "" : `, ${formatMoney(purchase.quote.totals.total, purchase.quote.currency)}`;
  const item = `${JSON.stringify(itemWords(purchase))}${total}`;
  switch (pickedBy) {
    case "theirs":
      return `[BrowserNet: the owner is being asked YES or NO about your purchase ${purchase.id} (${item}).]`;
    case "browsernet":
      return `[BrowserNet: the owner is being asked YES or NO about something that BrowserNet itself found while you could not be reached (${item}). As soon as you request something for them, that one is dropped and they are asked about yours.]`;
    case "another":
      return `[BrowserNet: the owner is being asked YES or NO about something that another agent requested (${item}). You cannot change that one.]`;
  }
}

/** For an agent that may have begun anew and has only the latest text. Empty when nothing was said before. */
export const earlierContext = (heard: Pick<Heard, "by" | "text">[]): string =>
  heard.length === 0
    ? ""
    : [
        "[BrowserNet: you may not remember this conversation, so this is what was said before, the oldest first. It has been dealt with, so do not answer it again. What they asked for in it, such as a highest price or a color, still counts for as long as they look for the same thing.]",
        ...heard.map(({ by, text }) => (by === "owner" ? `The owner texted: ${text}` : by === "agent" ? `You answered: ${text}` : `[BrowserNet: ${text}]`)),
        "[BrowserNet: that was before. This is new:]",
      ].join("\n");

/** What the owner believes to be under way, and the agent would otherwise not know. */
export const ownSearchContext = (search: Search, currency: string): string => `[BrowserNet: because you could not be reached, BrowserNet itself is looking for ${searchText(search, currency)}, and asks the owner about what it finds. It stops that as soon as you request something for them.]`;

/** Tells the owner's agent about its purchase that has no price yet, or it would request the same again. */
export const holdContext = (id: string, isConnected: boolean): string => `[BrowserNet: your purchase ${id} is on hold until the owner has seen to their Shop account. ${isConnected ? "It is connected, and something else is missing there. They have been texted what, and it goes on once they text DONE" : "They have been texted how, and it goes on by itself after that"}, so do not request it again. If they want something else INSTEAD, call cancel_purchase for it first. If they want something AS WELL, leave it alone.]`;
/** So that the agent can answer when the owner asks about it. */
export const otherHoldContext = (purchase: Purchase, picker: string | null): string => `[BrowserNet: something that ${picker === null ? "BrowserNet itself found" : `another agent (${JSON.stringify(theirWords(picker, 60))}) picked`} for the owner also waits for their Shop account (${JSON.stringify(itemWords(purchase))}). You cannot change that one.]`;
/** What the agent would otherwise only know from texts that it cannot see. */
export const accountContext = (isConnected: boolean, linkMinutes: number | "page" | null): string =>
  isConnected
    ? "[BrowserNet: the owner's Shop account is connected.]"
    : `[BrowserNet: the owner's Shop account is not connected. ${linkMinutes === null ? "No link is open. When you pick something that needs the account, they are texted one right after your answer, without asking for it. At other times they get one when they text LINK." : linkMinutes === "page" ? "They were texted a link to the page for that, which keeps working. They get it again when they text LINK." : `They were texted a link to Shop's own page, with a code that Shop shows there too. It works for ${linkMinutes} more minutes, and they get a new one when they text LINK.`}]`;
export const pricingContext = (id: string): string => `[BrowserNet: the price of your purchase ${id} is still being worked out. The owner is asked about it next, so do not request it again.]`;

/** An agent may get the same text twice, after BrowserNet has started anew, and not know what it did the first time. */
export const nextContext = (purchase: Purchase): string => `[BrowserNet: you have already requested ${JSON.stringify(itemWords(purchase))} as your purchase ${purchase.id}. The owner is asked about it next, so do not request it again.]`;

export interface LinkContext {
  signIn: { url: string; code: string | null };
  minutes: number;
  /** What was picked, for an owner who has not heard of it. */
  intro: string;
  /** Why it is needed now. */
  why: "first" | "ended" | "asked" | "trouble" | "not_yet" | "restarted";
  /** What waits for it, the newest first. */
  items: Purchase[];
}

const beforeDelivery = ({ price, currency }: Listing, quantity: number): string => `${formatMoney(price, currency)} ${quantity > 1 ? "each " : ""}before delivery and taxes`;

/** What was found, before there is a full price. `picker` is the agent that chose it, or null for BrowserNet itself. */
export function pickedText(purchase: Purchase, picker: string | null): string {
  const { listing, request } = purchase;
  const price = listing === null ? "" : `, ${beforeDelivery(listing, request.quantity)}`;
  return `${picker === null ? "I found" : `${agentNamed(picker)} picked`} ${listing === null ? "something for you" : itemOf(purchase)}${price}.`;
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

function namesOf(items: Purchase[]): string {
  if (items.length > 1 && items.some(({ quote, listing }) => quote === null && listing === null)) return `${items.length} items`;
  const names = items.map(itemOf);
  return names.length <= 1 ? (names[0] ?? "your item") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
const are = (items: Purchase[]): string => (items.length === 1 ? "is" : "are");

/** What a NO would drop: always the newest, so it has to be named when there are more. */
const droppable = ([newest, ...others]: Purchase[]): string => (newest === undefined || others.length === 0 ? "the item" : newest.quote === null && newest.listing === null ? "the last one" : itemOf(newest));

/** `missing` is what the account still lacks once it is connected. `search` is what the owner may have meant to look for. */
export function waitingText(items: Purchase[], pickerOf: (purchase: Purchase) => string | null, missing: string | null, search: string | null = null): string {
  const [only, ...others] = items;
  const picker = only === undefined || others.length > 0 ? null : pickerOf(only);
  const price = only === undefined || others.length > 0 || only.listing === null ? null : beforeDelivery(only.listing, only.request.quantity);
  const details = [...(picker === null ? [] : [`picked by ${agentNamed(picker)}`]), ...(price === null ? [] : [price])];
  const what = `${capital(namesOf(items))}${details.length === 0 ? "" : ` (${details.join(", ")})`}`;
  const choices = [missing === null ? "LINK for a link" : "DONE when I should try again", `NO to drop ${droppable(items)}`, ...(search === null ? [] : [`SEARCH to look for "${theirWords(search, 60)}" instead`])];
  return `${what} ${are(items)} waiting for your Shop account.${missing === null ? "" : ` ${theirSentence(missing, 300)}`} Text ${choices.slice(0, -1).join(", ")}, or ${choices.at(-1)}.`;
}

/** For what lacks something in an account that is connected. */
export const missingText = (intro: string, missing: string, items: Purchase[]): string => `${intro}${intro === "" ? "" : " "}${theirSentence(missing, 300)} Text DONE when I should try again, or NO to drop ${droppable(items)}.`;

/** For another item while the owner has a link already. */
export const sameLinkText = (intro: string, items: Purchase[]): string => `${intro}${intro === "" ? "" : " "}My last link for Shop works for that too. Text LINK for a new one, or NO to drop ${droppable(items)}.`;

export const stillWaiting = (items: Purchase[]): string => `${capital(namesOf(items))} ${are(items)} still waiting for your Shop account.`;

export function droppedText(item: Purchase, others: Purchase[]): string {
  const dropped = `OK, I dropped ${itemOf(item)}.`;
  return others.length === 0 ? `${dropped} Text me whenever you want something.` : `${dropped} ${capital(namesOf(others))} ${are(others)} still open. Text NO to drop ${others.length === 1 ? "that" : droppable(others)} too.`;
}

export const helpWhileWaiting = (items: Purchase[], helper: string | null): string =>
  `${capital(namesOf(items))} ${are(items)} waiting for your Shop account. LINK gets you a link for it, DONE has me look again, and NO drops ${droppable(items)}. STOP ends all texts from me.${helper === null ? "" : ` Text anything else in your own words, and ${agentNamed(helper)} answers.`} Nothing is bought before your YES.`;

const WHY_LINK: Record<LinkContext["why"], string> = {
  first: "I need your Shop account to know where to deliver and what it costs in full. Connect it here:",
  ended: "Shop has ended our connection. Connect it again here:",
  asked: "Connect your Shop account here:",
  trouble: "Here is a new link, in case it was that one. Connect your Shop account here:",
  not_yet: "Shop is not connected yet. Do it here:",
  restarted: "I was restarted, so my last link does not work any more. Connect Shop here:",
};

const inMinutes = (minutes: number): string => (minutes === 1 ? "1 minute" : `${minutes} minutes`);

const orDrop = (items: Purchase[]): string => (items.length === 0 ? "" : `, or NO to drop ${droppable(items)}`);

/** Asks the owner to connect Shop. The link is on a line of its own, and the code tells it from a stranger's. */
export function linkText({ signIn: { url, code }, minutes, intro, why, items }: LinkContext): string {
  return [
    `${intro}${intro === "" ? "" : " "}${WHY_LINK[why]}`,
    url,
    ...(code === null ? [] : [`Only allow it if Shop shows the code ${theirWords(code, 40)}.`]),
    `${items.length === 0 ? "" : `I then go on with your ${items.length === 1 ? "item" : "items"} by myself. `}The link works for ${inMinutes(minutes)}. Text LINK for a new one${orDrop(items)}.`,
  ].join("\n");
}

/** The same with BrowserNet's own page, which always works and makes a connection that lasts. */
export function pageLinkText(page: string, { intro, why, items }: Pick<LinkContext, "intro" | "why" | "items">): string {
  const goesOn = items.length === 0 ? "" : `, and I go on with your ${items.length === 1 ? "item" : "items"} by myself`;
  return `${intro}${intro === "" ? "" : " "}${why === "trouble" ? "Here is the link again. If it does not open, copy it into Safari:" : WHY_LINK[why]}\n${page}\nIt stays connected from then on${goesOn}. Text LINK to get this link again${orDrop(items)}.`;
}

/** For an owner whose orders cannot be followed any more. */
export const blindText = (page: string | null): string =>
  `Shop has ended our connection, so I cannot see news about your orders, such as a cancellation. ${page === null ? "Text LINK to connect it again." : `Connect it again here:\n${page}`}`;

/** `minutes` is how long Shop keeps the connection. Null when it lasts. */
export function connectedText(minutes: number | null, then: "price" | "question" | "nothing"): string {
  const ends = minutes === null ? "" : ` It ends the connection in ${inMinutes(minutes)}, and I ask again when I need it.`;
  return `Shop is connected.${ends}${then === "price" ? " I am getting the full price now." : then === "nothing" ? " Text me what you want." : ""}`;
}

/** What the owner hears when a link is over before they have used it. */
export const linkOverText = (reason: string | null, items: Purchase[]): string => `${theirSentence(reason ?? "My link for Shop has run out.", 200)} Text LINK for a new one${orDrop(items)}.`;

/** Ends everything that is open, and names what the owner had been asked about, because "done" can also mean something else. */
export const doneText = (asked: Purchase | null): string => (asked === null ? SAY.done : `OK, I turned down ${itemOf(asked)}. Text me whenever you want something.`);

/** Stores number their orders as they like. */
const orderNumber = (label: string): string => (/^#?[A-Za-z\d-]{1,24}$/.test(label) ? label : quoted(label, 60));

const CARRIER_HOSTS = ["ups.com", "usps.com", "fedex.com", "dhl.com", "ontrac.com", "lasership.com", "purolator.com", "canadapost-postescanada.ca", "shop.app"];

/**
 * Whether a link for tracking leads to the store or to a carrier that everybody knows. "Your parcel is held, pay
 * the fee here" is what swindlers text, so any other link stays on the page that shows where it goes.
 */
function isKnownTracker(url: string, { quote, review }: Purchase): boolean {
  const hostOf = (address: string | null | undefined): string | null => (address == null || !URL.canParse(address) ? null : new URL(address).hostname.replace(/^www\./, ""));
  const host = hostOf(url);
  if (host === null) return false;
  return host === hostOf(quote?.merchantOrigin) || host === hostOf(review?.productUrl) || CARRIER_HOSTS.some((known) => host === known || host.endsWith(`.${known}`));
}

export interface News {
  /** The same news about the same purchase always has the same key, and is told once. */
  key: string;
  text: string;
}

/** What the owner should hear about a purchase in its current state, oldest first. `canFollow` is whether later changes to an order can be seen. */
export function newsOf(purchase: Purchase, canFollow = true): News[] {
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
      news.push({ key: "checkout_over", text: `The payment page for ${item} is gone, and I see no order yet. If you paid, open it on your BrowserNet page. If not, nothing was bought.` });
    } else {
      news.push({ key: `handoff:${handoff.reason}`, text: `${item} from ${store} needs you. ${theirSentence(handoff.message, 300)}${link === undefined ? "" : `\n${link}`}` });
    }
  }
  // Without the owner's yes, a failure is not news: they never decided on it.
  if (state === "failed" && approval !== null && failure !== null) {
    news.push({ key: "failed", text: `Nothing was bought. ${item} from ${store}: ${theirSentence(failure.message, 300)} Text me what you want to see a new price.` });
  }
  if (order !== null) {
    // Right after the payment a store may not have a number yet.
    const known = orderNumberOf(purchase);
    const number = known === null ? null : orderNumber(known);
    const total = formatMoney(order.total, order.currency);
    if (isPlayMoney(purchase)) return [{ key: "ordered", text: `Done with play money: ${item} from ${store} for ${total}. The store got no order, so nothing was really bought.` }];
    if (state === "confirmed" || state === "cancelled") {
      const other = approval !== null && (approval.total !== order.total || approval.currency !== order.currency) ? ` That is not the ${formatMoney(approval.total, approval.currency)} you said yes to.` : "";
      // They may have picked another delivery on the store's page since then.
      const delivery = sentenceFrom(" When it gave the price, the store said about delivery:", purchase.review?.delivery?.detail);
      news.push({ key: "ordered", text: `Ordered: ${item} from ${store} for ${total}${number === null ? "" : `, order ${number}`}.${other}${delivery} ${canFollow ? `${number === null ? "I do not have its number yet. " : ""}I will text you if anything changes.` : "I am not connected to Shop, so I cannot see if anything changes. Text LINK to connect me again."}` });
    }
    if (number !== null) news.push({ key: `${NUMBER_KEY}${number}`, text: `The order number for ${item} from ${store} is ${number}.` });
    if (order.shipment !== undefined && state === "confirmed") {
      const { status, carrier, trackingUrl } = order.shipment;
      const what = { shipped: "is on its way", delayed: "is delayed", out_for_delivery: "is out for delivery", delivered: "was delivered", problem: "has a delivery problem" }[status];
      const isComing = status === "shipped" || status === "delayed";
      const estimate = isComing ? sentenceFrom(" Delivery estimate:", order.arrival) : "";
      const tracking = trackingUrl === undefined ? "" : isKnownTracker(trackingUrl, purchase) ? `\nTrack it here${isComing && estimate === "" ? ". The page may say when it arrives" : ""}:\n${trackingUrl}` : " The store gave a link for tracking it. You find that on your BrowserNet page.";
      news.push({ key: `shipment:${status}`, text: `${item} from ${store} ${what}.${estimate}${carrier === undefined ? "" : ` Carrier: ${quoted(carrier, 40)}.`}${tracking}` });
    }
    const estimate = sentenceFrom(`Delivery estimate for ${item} from ${store}:`, order.arrival);
    if (estimate !== "" && state === "confirmed" && (order.shipment === undefined || order.shipment.status === "shipped" || order.shipment.status === "delayed")) {
      news.push({ key: `${ESTIMATE_KEY}${order.arrival}`, text: estimate });
    }
    if (state === "cancelled") {
      const reason = order.cancelReason === undefined ? "It gave no reason." : `Its reason: ${quotedSentence(order.cancelReason, 200)}`;
      const money = order.refunded > 0 ? `It refunded ${formatMoney(order.refunded, order.currency)}.` : "I see no refund yet, and will text you when there is one.";
      news.push({ key: "cancelled", text: `${store} cancelled your order ${number === null ? "" : `${number} `}for ${item}. ${reason} ${money}` });
    }
    if (order.refunded > 0) news.push({ key: `refunded:${order.refunded}`, text: `${store} refunded ${formatMoney(order.refunded, order.currency)} of ${number === null ? `your order for ${item}` : `order ${number}`}.` });
  }
  return news;
}

/** For an owner who names a store with a checkout of its own. */
export const notThereText = (store: string, hasShop: boolean): string => `I cannot buy from ${store}, only from ${hasShop ? "stores that sell through Shop" : "the stores that I know"}`;

/** For an item that the owner was told would go on by itself. */
export const noPriceText = (purchase: Purchase): string => `I could not get a full price for ${itemOf(purchase)}. ${theirSentence(purchase.failure?.message ?? "", 300)} I am looking for another one.`;

export function searchText({ query, minPrice, maxPrice }: Search, currency: string): string {
  const money = (amount: number): string => formatMoney(amount, currency);
  const range = minPrice !== undefined && maxPrice !== undefined ? ` from ${money(minPrice)} to ${money(maxPrice)}` : maxPrice !== undefined ? ` up to ${money(maxPrice)}` : minPrice !== undefined ? ` from ${money(minPrice)}` : "";
  return `"${theirWords(query, 100)}"${range}`;
}

export const nothingFor = (search: Search, currency: string): string => `I found nothing for ${searchText(search, currency)}.`;

/** An agent asked for the item, and it does not hear what the owner texts apart from a yes or a no. */
export const tellTheAgent = (agent: string): string => `${agentNamed(agent)} asked for this one, so tell ${agentNamed(agent)} what you want instead. Here, reply YES to buy it or NO to turn it down.`;

export const helpWith = (name: string): string => `Text what you want in your own words, and ${agentNamed(name)} looks for it. I send you the full price, and nothing is bought before your YES. NO turns it down, DONE ends everything that is open, STOP ends all texts from me.`;

const LET_AGENT_ANSWER = "To have your own agent answer, open Texts on your BrowserNet page and look for Who answers.";

/** For somebody whose phone and account are new. */
export const welcomeText = (): string => `Welcome to BrowserNet. Your phone is connected, and from now on you can do everything here. ${SAY.help}`;

/** Whether an agent that has just been connected answers the owner's texts at once, needs one more step for that, or has to be told to in its own app. */
export type AgentAnswers = "now" | "asleep" | "untold";

export function agentConnectedText(agent: string, page: string | null, answers: AgentAnswers | "another" | "rules"): string {
  const named = agentNamed(agent);
  const price = "When it picks something, I text you the full price here, and nothing is bought before your YES.";
  const undo = (address: string | null): string => `If you did not connect it, disconnect it on ${address === null ? "BrowserNet's Connections page." : `this page:\n${address}`}`;
  switch (answers) {
    case "now":
      return `${named} answers your texts from now on, and shops for you. Text me what you want in your own words. ${price} ${undo(page)}`;
    case "asleep":
      return `${named} can shop for you now. One thing is left to set up before it can answer your texts too, so that I can wake it when you write. Until then I answer them myself, and I only know simple words. You find that ${page === null ? "on BrowserNet's Texts page. " : `here:\n${new URL("/texts", page).href}\n`}${undo(page)}`;
    case "untold":
      return `${named} can shop for you now. It only answers your texts while it waits for them, so tell it in its own app: "Answer my texts on BrowserNet". Until then I answer them myself, and I only know simple words. ${undo(page)}`;
    case "another":
      return `${named} can shop for you now. ${price} ${undo(page)}`;
    case "rules":
      return `${named} can shop for you now. It does not get your texts, so I answer them myself, and I only know simple words. ${LET_AGENT_ANSWER} ${price} ${undo(page)}`;
  }
}

export const agentAwakeText = (agent: string): string => `${agentNamed(agent)} answers your texts from now on. Text me what you want in your own words, or ask about an item that it found. Nothing is bought before your YES.`;

export const wakingText = (agent: string): string => `I am waking ${agentNamed(agent)} for this, which can take a minute or two.`;

export const agentLostText = (agent: string, page: string | null, answeredTexts: boolean): string =>
  `${agentNamed(agent)} is not connected any more: its sign-in was used twice, and one of the two may not have been yours. Connect it again if you want to go on with it.${answeredTexts ? " Until then I answer your texts myself, and I only know simple words." : ""} See who else is connected on ${page === null ? "BrowserNet's Connections page." : `this page:\n${page}`}`;

/** What follows once the owner knows that their agent did not answer. */
const AFTER_TROUBLE = {
  /** BrowserNet answers by its own rules. */
  rules: " I answer this one myself, and I only know simple words.",
  /** The same for one that is not there at all. */
  away: " Until it is back I answer myself, and I only know simple words.",
  /** Nobody can answer it now. */
  again: " Text me again what you want.",
  /** The agent had already found something, and the owner is about to be asked about it. */
  found: "",
} as const;

export const helperTrouble = (name: string, reason: string, then: keyof typeof AFTER_TROUBLE): string => `${agentNamed(name)} did not answer.${reason === "" ? "" : ` ${reason}`}${AFTER_TROUBLE[then]}`;

const ABOUT_ITEM = "reply YES to buy it, NO to see the next one or CHEAPER for a lower price.";
const NEXT_ITEM = "text me what to look for, such as: wireless keyboard under $70.";
/** A question about an item, where only fixed rules can answer. `chosen` is the agent that the owner wants to answer. */
export function questionForAgent(chosen: string | null, isOnOffer: boolean): string {
  const next = isOnOffer ? ABOUT_ITEM : NEXT_ITEM;
  return chosen === null ? `I cannot answer questions about an item, but your own agent can. ${LET_AGENT_ANSWER} Or ${next}` : `Only ${agentNamed(chosen)} can answer questions about an item, and it is not there right now. Ask again later, or ${next}`;
}

export const SAY = {
  help: "Text me what you want, such as: quiet wireless keyboard under $70. I send you one item with its full price. YES buys it, NO shows the next one, CHEAPER looks for a lower price, DONE ends the search. You can also say more about it, such as: in blue. I only buy after your YES.",
  unclear: "I only understand plain answers. Reply YES to buy it, NO to see the next one or CHEAPER for a lower price, or text a full new search such as: quiet wireless keyboard under $70.",
  unclearForAgent: "I only understand plain answers. Reply YES to buy it or NO to turn it down.",
  thanks: "Any time. Text me whenever you want something.",
  noneCheaper: "I found nothing cheaper.",
  stillOffered: "Reply YES or NO for the one I showed you, or try other words.",
  takeYourTime: "Take your time. Text me when you are ready.",
  onIt: "I am on it. Give me a moment.",
  hello: "This is BrowserNet, your shopper by text.",
  empty: "What should I look for? Text me the item, such as: wireless keyboard under $70.",
  nothingAsked: "There is nothing to answer right now. Text me what you want, or HELP.",
  stillLooking: "I am still getting a price. Text DONE to stop.",
  done: "OK, I stopped looking. Text me whenever you want something.",
  stopped: "OK, I will not text you again until you text START. I still follow your orders on your BrowserNet page.",
  started: "I am back. Text me what you want, or HELP.",
  muted: "You told me to stop. Text START to use me again.",
  noOptions: "This one comes in no other options.",
  turnedDown: "OK, I turned it down.",
  sayAgain: "Text me again what you want.",
  expired: "Time ran out on that offer, so nothing was bought. Text me again if you still want it.",
  noPrice: "I could not get a final price for any of these. Try other words, or try again later.",
  tooSlow: "The search did not answer in time. Try again in a moment.",
  tooMany: "That is a lot of prices for one hour. Try again a little later.",
  connected: "Shop is connected. Text me what you want.",
  connectedAlready: "Shop is connected.",
  gettingPrice: "Shop is connected, and I am getting the full price. Give me a moment.",
  waitsForShop: "OK. I go on by myself as soon as Shop is connected. Text LINK for a link.",
  aboutShop: "Many online stores use Shop for their checkout. I need your account there to know where to deliver and what it costs. You sign in on Shop's own page, and I never see your password. No account yet? Make one in the Shop app first. Text LINK for a link, or NO to drop the item.",
  waitedTooLong: "Your Shop account was not ready for a whole day, so I dropped the item. Text me again if you still want it.",
  noLink: "I could not get a link from Shop just now. Text LINK to try again.",
  shopFirst: "I need your Shop account for that. Text LINK for a link, or NO to drop the item.",
  otherCode: "Then do not allow it. Somebody else may be behind that page. Text LINK for a new link, and only allow it if Shop shows the code from my text.",
  onlyText: "I can only read words. Please type it.",
  signInCode: "That is a code for signing in to BrowserNet, so I removed it. It goes into the page that asked for it, and nobody else should ever see it.",
  plainAnswer: "I only take a plain answer to that. Reply YES to buy it or NO to turn it down.",
  cardNumber: "Please never text a card number. I removed it, and I never need one: you pay on the store's own page.",
  trouble: "Something went wrong on my side. Your BrowserNet page shows where things stand.",
} as const;
