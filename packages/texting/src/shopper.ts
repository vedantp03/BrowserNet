import { randomUUID } from "node:crypto";
import { type Actor, CatalogError, formatMoney, isPlayMoney, type PhoneStatus, type Product, type ProductCatalog, type Purchase, type PurchaseService, type PurchaseState, ServiceError, type StoreAccount, type StoreAccountEvent, type StoreAccountStatus, TEXT_AGENT, type TextLine, untilAborted } from "@browsernet/contracts";
import { HelperError, type TextHelper } from "./helper.ts";
import { isAboutItem, isAboutTrust, isImpatient, isClearlySearch, isPlainTrait, isQuestion, isRejection, isSlipOfNo, namedIn, type Reading, readAboutShop, readPlainWord, readText, refined, type Search } from "./read.ts";
import { type Candidate, type Heard, NEW_STATE, type SearchState, type State, StateSchema } from "./state.ts";
import { accountContext, agentAwakeText, type AgentAnswers, agentConnectedText, agentLostText, agentNamed, agentsReason, blindText, connectedText, doneText, droppedText, earlierContext, ESTIMATE_KEY, helperContext, helperText, helperTrouble, helpWhileWaiting, helpWith, holdContext, itemOf, itemWords, type LinkContext, linkOverText, linkText, missingText, newsOf, noPriceText, notThereText, nothingFor, NUMBER_KEY, otherHoldContext, ownSearchContext, pageLinkText, pickedText, nextContext, pricingContext, questionForAgent, questionText, quoted, reminderText, sameLinkText, SAY, searchText, stillWaiting, tellTheAgent, theirWords, trustText, wakingText, waitingText, welcomeText, withdrawnText } from "./wording.ts";

export interface TextShopperOptions {
  service: PurchaseService;
  catalog: ProductCatalog;
  /** Where the stores learn the owner's address from. Null when they need no account. */
  account?: StoreAccount | null;
  owner: Actor;
  /** In minor units. No single purchase can cost more. */
  limit: { perPurchase: number; currency: string };
  /** The name that the owner gave an agent. */
  agentName: (id: string) => string;
  /** The owner's agent that answers. Without one, BrowserNet answers by fixed rules. */
  helper?: () => TextHelper | null;
  /** Whether a text holds a code that lets somebody into the owner's account. No agent may ever get to see one. */
  holdsCode?: (text: string) => boolean;
  /** The connection to the owner's phone, for showing how it is. */
  phone?: () => PhoneStatus | null;
  /** The page with the owner's connections, if they can open it from their phone. */
  connectionsUrl?: string | null;
  /** The page where they connect Shop so that it stays connected. Without one, they get links to Shop's own page, for an hour. */
  connectPageUrl?: string | null;
  /** Holds the owner's address and payment links, so it must be private to them. */
  store: { load(): Promise<unknown>; save(value: unknown): Promise<void> };
  clock?: () => number;
  /** How long an approval on Shop's page may take to get here. */
  approvalMs?: number;
  report?: (context: string, error: unknown) => void;
}

/** A text that came over the phone. */
export interface PhoneText {
  /** The service's own ID, by which a second delivery is recognized. */
  id: string;
  /** Null when it was a picture, a voice message or the like. */
  text: string | null;
  /** How long the owner had had one of our texts when they sent this, in milliseconds. Null when they had not had it. */
  shownFor: (messageId: string) => number | null;
}

export interface TextShopper extends TextLine {
  /** Settles once the text has been dealt with and saved. Rejects when it was not, so that it has to come again. */
  take(text: PhoneText): Promise<void>;
  /** The first text to somebody new. */
  welcome(): Promise<void>;
  /** Tells the owner that an agent can shop for them from now on, and whether it answers their texts as well. */
  announceAgent(name: string, answers?: AgentAnswers | null): Promise<void>;
  /** This agent can be woken from now on, so it answers. */
  announceAwake(name: string): Promise<void>;
  /** That an agent is not connected any more, for an owner who has not ended that. */
  announceLoss(name: string, answeredTexts: boolean): Promise<void>;
  /** Calls back after every change that has been saved. */
  onChange(listener: () => void): () => void;
  close(): Promise<void>;
}

type Question = NonNullable<State["question"]>;
/** How long the owner had had one of the texts about the question when they answered. Null when they had not had it. */
type ShownFor = (question: Question, text: "messageId" | "askedIn") => number | null;

const MAX_MESSAGES = 300;
const MAX_TOLD = 2_000;
const MAX_TAKEN = 300;
const RECENT = 200;
const PAGE = 10;
const MAX_FAILURES = 4;
/** How many stores are asked for a price before the owner hears of an item that is over their limit. Each opens a checkout. */
const MAX_PRICED = 3;
/** How many pages to look through for something that was not shown yet. */
const MAX_PAGES = 3;
/** "Cheaper" has to be worth another text. */
const CHEAPER = 0.8;
const CATALOG_TIMEOUT_MS = 25_000;
/** An agent may try several stores for one answer. */
export const HELPER_TIMEOUT_MS = 4 * 60_000;
/** How often in a row BrowserNet gives the agent news to act on before the owner has said something again. */
const MAX_NUDGES = 3;
/** Nobody reads a new offer and answers it this fast, so such a YES was probably meant for the offer before. */
const TOO_FAST_MS = 5_000;
const JUST_ENDED_MS = 60_000;
/** A link that the owner has already is only pointed to when it still works for this long. */
const LINK_LEAST_MS = 5 * 60_000;
/** The link to BrowserNet's own page keeps working. This is only how long "done" is about it when nothing waits. */
const PAGE_LINK_MS = 15 * 60_000;
/** Shop is asked every five seconds whether the owner has approved. */
const APPROVAL_MS = 8_000;
/** After this, "done" no longer means that the owner has connected Shop. */
const JUST_CONNECTED_MS = 10 * 60_000;
/** Everything that the owner has not decided on yet. */
const OPEN_STATES: PurchaseState[] = ["draft", "on_hold", "quoted", "awaiting_approval"];
const MAX_NOTES = 10;
/** Orders older than this are not followed any more. */
const FOLLOWED_MS = 30 * 24 * 60 * 60_000;
/** How far back an agent without a memory of the conversation is told what was said. */
const EARLIER_MS = 6 * 60 * 60_000;
const MAX_HEARD = 16;
const MAX_HEARD_TEXT = 500;
/** How many delivery estimates are told for one order. */
const MAX_ESTIMATES = 3;
/** What an agent is asked to do about news. */
const OFFER_ANOTHER = "Offer them the next best thing, or ask what they want instead.";
/** A text that has not arrived by then was probably lost. */
const ON_ITS_WAY_MS = 30_000;
/** Longer than any phone number or price. Kept out even when it is no valid card number. */
const CARD_NUMBER = /\d(?:[ -]?\d){12,18}/g;

const isKnown = ({ seen, passed }: SearchState, productId: string): boolean => seen.includes(productId) || passed.includes(productId);
const nothingFound = (): Omit<SearchState, "search" | "seen"> => ({ passed: [], candidates: [], cursor: null, current: null, over: null, priced: 0, choices: [], failures: 0 });

const defaultReport = (context: string, error: unknown): void => console.error(`[browsernet/texting] ${context}: ${error instanceof Error ? error.name : "unknown error"}`);

/**
 * Follows one conversation with the owner, one question at a time. It has no language model. The owner's own
 * agent answers when there is one, and fixed rules do otherwise. A yes, a no and a stop never reach the agent.
 */
export async function openTextShopper(options: TextShopperOptions): Promise<TextShopper> {
  const { service, catalog, account = null, owner, limit, agentName, helper = () => null, holdsCode = () => false, phone = () => null, connectionsUrl = null, connectPageUrl = null, store, clock = Date.now, approvalMs = APPROVAL_MS, report = defaultReport } = options;
  const agent: Actor = { kind: "agent", id: TEXT_AGENT.id };
  const saved = StateSchema.safeParse(await store.load());
  const state: State = saved.data ?? structuredClone(NEW_STATE);
  const told = new Map(state.told.map(([id, keys]) => [id, new Set(keys)]));
  const closing = new AbortController();
  /** The agent is at work. Whatever comes in the meantime waits for its next turn. */
  let turn: AbortController | null = null;
  let turnDone: Promise<void> = Promise.resolve();
  let nudges = 0;
  /** What the agent had asked for before its turn began. It does not notice by itself what becomes of that. */
  let knownToTurn: ReadonlySet<string> = new Set();
  /** A store is working out the price of something that the agent picked. */
  let isQuoting = false;
  /** The owner's own search has an item that waits for their Shop account. */
  let isSearchOnHold = false;
  let waiting = 0;
  const listeners = new Set<() => void>();
  let tail: Promise<void> = Promise.resolve();

  const save = (): Promise<void> => store.save({ ...state, told: [...told].slice(-MAX_TOLD).map(([id, keys]) => [id, [...keys]]) });

  /** One thing at a time, so that an answer always meets the question it was given to. */
  function inTurn(context: string, work: () => Promise<void>, onError?: () => void): Promise<void> {
    waiting += 1;
    tail = tail.then(async () => {
      try {
        if (closing.signal.aborted) return;
        await work();
      } catch (error) {
        if (closing.signal.aborted) return;
        report(context, error);
        onError?.();
      } finally {
        waiting -= 1;
        await save().catch((error: unknown) => report("could not save the conversation", error));
        for (const listener of listeners) listener();
      }
    });
    return tail;
  }

  function add(from: "owner" | "browsernet", text: string, id: string = randomUUID()): void {
    if (state.messages.some((message) => message.id === id)) return;
    state.messages.push({ id, at: new Date(clock()).toISOString(), from, text: text.slice(0, 4_000) });
    state.messages.splice(0, state.messages.length - MAX_MESSAGES);
  }
  const say = (text: string): void => add("browsernet", text);

  /** For what the owner has to do about Shop, so that a yes or a no that follows is taken for an answer to it. */
  function sayAboutShop(text: string): void {
    say(text);
    state.shopText = state.messages.at(-1)?.id ?? "";
  }

  /** Tells the agent with its next turn. */
  function note(text: string): void {
    if (helper() !== null) state.notes = [...state.notes, text].slice(-MAX_NOTES);
  }

  function sayQuestion(question: Question, text: string): void {
    say(text);
    question.messageId = state.messages.at(-1)?.id ?? "";
  }

  function endQuestion(): void {
    if (state.question !== null) Object.assign(state, { lastEndedAt: clock(), isAnswerDue: false });
    state.question = null;
  }

  function ask(purchase: Purchase): void {
    if (purchase.quoteHash === null) return;
    isQuoting = false;
    const mine = state.search?.current?.purchaseId === purchase.id ? state.search : null;
    const candidate = mine?.current?.candidate;
    const isHelpers = purchase.agentId === helper()?.agentId;
    state.question = { purchaseId: purchase.id, quoteHash: purchase.quoteHash, askedAt: clock(), repeated: false, isChecked: false, messageId: "", askedIn: "" };
    sayQuestion(
      state.question,
      questionText(purchase, {
        agent: mine === null && !isHelpers ? agentName(purchase.agentId) : null,
        options: candidate?.options ?? [],
        hasChoices: candidate?.hasChoices ?? false,
        limit: mine?.search.maxPrice,
      priced: mine?.priced,
        also: mine !== null ? "rules" : isHelpers ? "helper" : null,
      }),
    );
    state.question.askedIn = state.question.messageId;
  }

  /** Lets go of a purchase that nobody has said yes to. One that has moved on by itself is left alone. */
  async function drop(id: string): Promise<void> {
    const { state: at } = await service.getPurchase(owner, id);
    if (!OPEN_STATES.includes(at)) return;
    try {
      if (at === "awaiting_approval") await service.decline(owner, id);
      else await service.cancel(owner, id);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
    }
  }

  async function endSearch(): Promise<void> {
    const { current = null, over = null } = state.search ?? {};
    state.search = null;
    if (over !== null) await callOff(over.purchaseId);
    if (current === null) return;
    if (state.question?.purchaseId === current.purchaseId) endQuestion();
    await drop(current.purchaseId);
  }

  function toCandidate({ id, choices, offers }: Product, wanted: Candidate["options"] = [], merchantId?: string): Candidate | null {
    const fits = offers.filter((offer) => offer.available && wanted.every(({ name, label }) => offer.options.some((option) => option.name === name && option.label === label)));
    const offer = fits.find((other) => other.merchantId === merchantId) ?? fits[0];
    if (offer === undefined) return null;
    return { productId: id, merchantId: offer.merchantId, sku: offer.sku, options: offer.options, hasChoices: choices.some(({ values }) => values.length > 1) };
  }

  const catalogSignal = (): AbortSignal => AbortSignal.any([closing.signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]);

  async function fetchPage(search: SearchState): Promise<void> {
    const { ceiling, cursor } = search;
    const highest = Math.min(ceiling ?? Infinity, search.search.maxPrice ?? Infinity);
    const page = await catalog.search({ ...search.search, ...(highest < Infinity && { maxPrice: highest }), limit: PAGE, ...(cursor !== null && { cursor }) }, catalogSignal());
    search.candidates.push(...page.products.filter(({ id }) => !isKnown(search, id)).flatMap((product) => toCandidate(product) ?? []));
    // A page with nothing to buy ends the search, or an odd catalog could keep it going for ever.
    search.cursor = page.products.length === 0 ? null : page.nextCursor;
  }

  /** Asks the store for the full price of an item. The question follows once the store has answered. */
  async function request(search: SearchState, candidate: Candidate, isSettled = false): Promise<void> {
    const { merchantId, sku } = candidate;
    const reason = `You texted: ${theirWords(search.search.query, 200)}`;
    const { id } = await service.requestPurchase(agent, { merchantId, sku, quantity: 1, maxTotal: limit.perPurchase, reason }, `text-${randomUUID()}`);
    search.current = { purchaseId: id, candidate, isSettled };
    search.choices = [];
    if (!search.seen.includes(candidate.productId)) search.seen.push(candidate.productId);
  }

  /** Asks for the price of the next item that was found. False when there is none. */
  async function requestNext(search: SearchState, isFirst = false): Promise<boolean> {
    let mayFetch = isFirst || search.cursor !== null;
    while (search.failures < MAX_FAILURES) {
      if (search.candidates.length === 0 && mayFetch) await fetchPage(search);
      mayFetch = search.cursor !== null;
      const candidate = search.candidates.shift();
      if (candidate === undefined) return false;
      // Another page may have named it too.
      if (isKnown(search, candidate.productId)) continue;
      try {
        await request(search, candidate);
        return true;
      } catch (error) {
        if (!(error instanceof ServiceError) || error.code !== "INVALID_REQUEST") throw error;
        search.failures += 1;
      }
    }
    return false;
  }

  async function offerNext(search: SearchState, isFirst = false): Promise<void> {
    search.current = null;
    let known: string | null = null;
    try {
      if (await requestNext(search, isFirst)) return;
    } catch (error) {
      known = explain(error);
      if (known === null) throw error;
    }
    if (takeBack(search)) return;
    state.search = null;
    say(known ?? (search.failures > 0 ? SAY.noPrice : `I found nothing more for ${searchText(search.search, limit.currency)} from a store that I could check. Try other words.`));
  }

  /** The owner has answered, so the next items are held against their limit anew. */
  async function offerAnother(search: SearchState): Promise<void> {
    Object.assign(search, { failures: 0, priced: 0 });
    await offerNext(search);
  }

  /** Goes on with the least expensive item that is over the limit. The question says that it is. */
  function takeBack(search: SearchState): boolean {
    if (search.over === null) return false;
    const { purchaseId, candidate } = search.over;
    Object.assign(search, { current: { purchaseId, candidate, isSettled: true }, over: null });
    return true;
  }

  /** Ends a purchase that the owner never heard of, so it is no NO of theirs. */
  async function callOff(id: string): Promise<void> {
    await service.cancel(agent, id).catch((error: unknown) => {
      if (!(error instanceof ServiceError)) throw error;
    });
  }

  async function passOver(search: SearchState, { purchaseId, candidate: { productId } }: { purchaseId: string; candidate: Candidate }): Promise<void> {
    search.seen = search.seen.filter((id) => id !== productId);
    search.passed.push(productId);
    await callOff(purchaseId);
  }

  /**
   * Whether the search goes on before the owner is asked, because delivery took this item over their limit. Only the
   * least expensive one of those stays open.
   */
  async function lookFurther(search: SearchState, { quote }: Purchase): Promise<boolean> {
    const { current, over } = search;
    const { maxPrice } = search.search;
    if (current === null || current.isSettled) return false;
    const total = quote?.totals.total ?? 0;
    if (maxPrice === undefined || total <= maxPrice) {
      current.isSettled = true;
      search.over = null;
      if (over !== null) await passOver(search, over);
      return false;
    }
    const isOverOpen = over !== null && (await service.getPurchase(owner, over.purchaseId)).state === "awaiting_approval";
    // Nothing is said about how this one compares with one that cannot be had any more.
    if (!isOverOpen) search.priced = 0;
    search.priced += 1;
    const isLeast = !isOverOpen || total < over.total;
    if (isLeast) search.over = { purchaseId: current.purchaseId, candidate: current.candidate, total };
    const other = isLeast ? over : current;
    try {
      if (search.priced < MAX_PRICED) await offerNext(search);
      else takeBack(search);
    } finally {
      // Last, so that a crash in between leaves something to go on with.
      if (other !== null) await passOver(search, other);
    }
    return true;
  }

  /** What the owner has heard of in this search. */
  function shownIn({ seen, current, over }: SearchState): string[] {
    const isShown = state.question !== null || isSearchOnHold;
    return seen.filter((id) => id !== over?.candidate.productId && (isShown || id !== current?.candidate.productId));
  }

  function explain(error: unknown): string | null {
    if (error instanceof CatalogError) return theirWords(error.message, 300);
    if (error instanceof DOMException && error.name === "TimeoutError") return SAY.tooSlow;
    if (error instanceof ServiceError) return error.code === "TOO_MANY_REQUESTS" || error.code === "TOO_MANY_WAITING" ? SAY.tooMany : null;
    return null;
  }

  async function startSearch(search: Search, seen: string[] = []): Promise<void> {
    state.wanted = null;
    // What waits for the owner's account is only given up for something that there is.
    if (state.search !== null && isSearchOnHold) return lookAgain(state.search, { search });
    // With no offer open, a YES after this text can only be for what it finds, however fast it comes.
    if (state.question === null) state.lastEndedAt = null;
    await endSearch();
    // An agent's request stays open. It is asked about again when this search is over.
    endQuestion();
    state.search = { search, ...nothingFound(), seen };
    await offerNext(state.search, true);
  }

  /** What becomes of the item that the owner has heard of, when nothing else was found. */
  async function whatStays(): Promise<string> {
    const current = state.search?.current;
    if (state.question !== null) return ` ${SAY.stillOffered}`;
    return isSearchOnHold && current != null ? ` ${stillWaiting([await service.getPurchase(owner, current.purchaseId)])}` : "";
  }

  /** Searches again with other terms. The owner's item stays until there is something else to show. */
  async function lookAgain(before: SearchState, change: Pick<SearchState, "search" | "ceiling">, none = nothingFor(change.search, limit.currency)): Promise<void> {
    const next: SearchState = { ...change, ...nothingFound(), seen: shownIn(before) };
    try {
      for (let page = 0; page < MAX_PAGES && next.candidates.length === 0 && (page === 0 || next.cursor !== null); page += 1) await fetchPage(next);
    } catch (error) {
      const known = explain(error);
      if (known === null) throw error;
      return say(isSearchOnHold ? `${known}${await whatStays()}` : known);
    }
    if (next.candidates.length === 0) return say(`${none}${await whatStays()}`);
    if (isSearchOnHold && before.current !== null) say(`OK, I dropped ${itemOf(await service.getPurchase(owner, before.current.purchaseId))}.`);
    await endSearch();
    // One that an agent asked for comes again after this.
    endQuestion();
    state.search = next;
    await offerNext(next);
  }

  async function cheaper(search: SearchState): Promise<void> {
    if (search.current === null) return say(SAY.stillLooking);
    const { quote } = await service.getPurchase(owner, search.current.purchaseId);
    if (quote === null) return isSearchOnHold ? sayAboutShop(SAY.shopFirst) : say(SAY.stillLooking);
    const { subtotal, total } = quote.totals;
    const { minPrice, ...wanted } = search.search;
    // The next one probably costs as much to deliver, so the item has to make up for that too.
    const over = wanted.maxPrice === undefined ? 0 : Math.max(0, total - wanted.maxPrice);
    const ceiling = Math.floor(Math.min(subtotal * CHEAPER, subtotal - over));
    if (ceiling <= 0) return say(`${SAY.noneCheaper}${await whatStays()}`);
    await lookAgain(search, { search: { ...wanted, ...(minPrice !== undefined && minPrice <= ceiling && { minPrice }) }, ceiling }, SAY.noneCheaper);
  }

  async function changePrices(search: SearchState, prices: Pick<Search, "minPrice" | "maxPrice">): Promise<void> {
    const wanted: Search = { query: search.search.query, ...prices };
    if (state.question === null) return startSearch(wanted, shownIn(search));
    await lookAgain(search, { search: wanted });
  }

  async function refine(search: SearchState, more: { words: string; place: "before" | "after" }): Promise<void> {
    const { current } = search;
    if (state.question !== null && current !== null && current.candidate.hasChoices) {
      // The shown item may come in what is asked for.
      if (search.choices.length === 0) {
        await loadChoices(search, current.candidate).catch((error: unknown) => {
          if (explain(error) === null) throw error;
        });
      }
      const wanted = readChoice(more.words.replace(/^in\s+(?:a\s+)?/, ""), search, true);
      if (wanted !== null) return choose(search, wanted);
    }
    const wanted: Search = { ...search.search, query: refined(search.search.query, more) };
    if (state.question === null) return startSearch(wanted, shownIn(search));
    await lookAgain(search, { search: wanted, ...(search.ceiling !== undefined && { ceiling: search.ceiling }) });
  }

  /**
   * Whether a YES or a NO was sent before the owner had our last text about the question. It can then be meant for
   * something else, such as the question before or what the agent has just said.
   */
  async function hasCrossed(question: Question, shownFor: ShownFor): Promise<boolean> {
    if (shownFor(question, "messageId") !== null) return false;
    const saidAt = state.messages.find(({ id }) => id === question.messageId)?.at;
    const isOnItsWay = saidAt !== undefined && clock() - Date.parse(saidAt) < ON_ITS_WAY_MS;
    // The text that asks again needs no other one behind it, unless it was lost.
    if (!question.repeated || !isOnItsWay) {
      question.repeated = true;
      sayQuestion(question, `Our texts crossed. ${reminderText(await service.getPurchase(owner, question.purchaseId))}`);
      question.askedIn = question.messageId;
    }
    return true;
  }

  /** Whether the owner has said yes to something and has not heard yet how it goes on. */
  async function isOnIt(): Promise<boolean> {
    const accepted = await service.listPurchases(owner, { states: ["approved", "paying"], limit: RECENT });
    return accepted.some(({ walletApprovalUrl }) => walletApprovalUrl === null);
  }

  async function yes(shownFor: ShownFor): Promise<void> {
    const { question, lastEndedAt, isAnswerDue } = state;
    if (question !== null) for (const earlier of state.unanswered) if (earlier.about !== null) earlier.about = "";
    if (question === null) return say((await isOnIt()) ? SAY.onIt : state.search === null ? SAY.nothingAsked : SAY.stillLooking);
    const purchase = await service.getPurchase(owner, question.purchaseId);
    const canBeForAnother = isAnswerDue || (lastEndedAt !== null && question.askedAt - lastEndedAt < JUST_ENDED_MS);
    const isTooFast = canBeForAnother && (shownFor(question, "askedIn") ?? 0) < TOO_FAST_MS;
    // While the agent is looking for something else, a YES could be for that. With a link out, it could be for Shop.
    // Somebody in a hurry sends two for the question before, so "our texts crossed" does not make the second one count.
    if (((isTooFast && !question.isChecked) || (!question.repeated && (turn !== null || isLinkOut()))) && purchase.quote !== null) {
      Object.assign(question, { repeated: true, isChecked: true });
      const { totals, currency } = purchase.quote;
      sayQuestion(question, `${isTooFast ? "That came right after my last text, so to" : "To"} be sure: reply YES again to buy ${itemOf(purchase)} for ${formatMoney(totals.total, currency)}.`);
      question.askedIn = question.messageId;
      return;
    }
    if (state.search?.current?.purchaseId === question.purchaseId) state.search = null;
    endQuestion();
    state.connectedAt = null;
    try {
      await service.approve(owner, question.purchaseId, question.quoteHash);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      say(`Nothing was bought. ${theirWords(error.message, 300)}`);
    }
  }

  async function no(): Promise<void> {
    const { question, search } = state;
    if (question === null && search !== null && search.current !== null && isSearchOnHold) {
      // "Next", about an item that they have only heard the name of.
      await drop(search.current.purchaseId);
      return offerAnother(search);
    }
    if (question === null) return say(search === null ? SAY.nothingAsked : SAY.stillLooking);
    endQuestion();
    state.connectedAt = null;
    await drop(question.purchaseId);
    if (search?.current?.purchaseId !== question.purchaseId) return say(SAY.turnedDown);
    await offerAnother(search);
  }

  /** What the item comes in, where there is more than one of it. */
  async function loadChoices(search: SearchState, { productId, options: chosen }: Candidate): Promise<Product["choices"]> {
    const { choices } = await catalog.lookup({ productId, ...(chosen.length > 0 && { options: chosen }) }, catalogSignal());
    const several = choices.filter(({ values }) => values.length > 1);
    search.choices = several.map(({ name, values }) => ({ name, labels: values.map(({ label }) => label) }));
    return several;
  }

  async function showOptions(): Promise<void> {
    const { search, question } = state;
    const current = search?.current;
    if (search === null || current == null || question?.purchaseId !== current.purchaseId) return say(SAY.nothingAsked);
    try {
      const several = await loadChoices(search, current.candidate);
      if (several.length === 0) return say(SAY.noOptions);
      const lines = several.map(({ name, values }) => quoted(`${theirWords(name, 40)}: ${values.map(({ label, available }) => (available === false ? `${label} (sold out)` : label)).join(", ")}`, 440));
      say(`The store offers:\n${lines.join("\n")}\nReply with what you want, such as: ${quoted(several[0]?.values[0]?.label ?? "", 60)}`);
    } catch (error) {
      const known = explain(error);
      if (known === null) throw error;
      say(known);
    }
  }

  /** The options named in a text such as "black, size 11". Null when any part of it is something else. Loosely, a part of a name will do. */
  function readChoice(text: string, { choices }: SearchState, isLoose = false): Candidate["options"] | null {
    // The options stand between quotation marks in our text, so the owner may repeat those.
    const lower = (value: string): string => value.toLowerCase().replace(/["\u201C\u201D]/g, "").replace(/\s+/g, " ").trim();
    const wanted: Candidate["options"] = [];
    const find = (part: string): boolean => {
      for (const { name, labels } of choices) {
        const label = labels.find((other) => [lower(other), `${lower(name)} ${lower(other)}`, `${lower(name)}: ${lower(other)}`].includes(part));
        if (label === undefined || wanted.some((option) => option.name === name)) continue;
        wanted.push({ name, label });
        return true;
      }
      if (!isLoose) return false;
      // "black" for "Matte Black", as long as nothing else is black too.
      const close = choices.flatMap(({ name, labels }) => labels.filter((label) => ` ${lower(label)} `.includes(` ${part} `)).map((label) => ({ name, label })));
      const [only] = close;
      if (only === undefined || close.length > 1 || wanted.some(({ name }) => name === only.name)) return false;
      wanted.push(only);
      return true;
    };
    // The whole text first, because a label can hold a comma itself.
    if (find(lower(text))) return wanted;
    return text.split(/,|\band\b/i).map(lower).every((part) => part !== "" && find(part)) ? wanted : null;
  }

  async function choose(search: SearchState, wanted: Candidate["options"]): Promise<void> {
    const { current } = search;
    if (current === null) return;
    const others = current.candidate.options.filter(({ name }) => !wanted.some((option) => option.name === name));
    const all = [...others, ...wanted];
    try {
      const next = toCandidate(await catalog.lookup({ productId: current.candidate.productId, options: all }, catalogSignal()), all, current.candidate.merchantId);
      const names = quoted(all.map(({ name, label }) => `${theirWords(name, 40)} ${theirWords(label, 60)}`).join(", "), 300);
      if (next === null) return say(`${names} is not available. Reply with something else, or YES or NO for the one I showed you.`);
      endQuestion();
      await drop(current.purchaseId);
      Object.assign(search, { current: null, priced: 0 });
      await request(search, next, true);
    } catch (error) {
      const known = explain(error);
      if (known === null) throw error;
      say(known);
      if (search.current === null) state.search = null;
    }
  }

  const isLinkOut = (): boolean => state.linkUntil !== null && clock() < state.linkUntil;
  const openPurchases = (): Promise<Purchase[]> => service.listPurchases(owner, { states: OPEN_STATES, limit: RECENT });
  const openPurchasesOf = async (agentId: string): Promise<Purchase[]> => (await openPurchases()).filter((purchase) => purchase.agentId === agentId);
  const holdKey = ({ hold }: Purchase): string => `hold:${hold?.since ?? ""}`;
  /** Whether the owner has heard that this purchase waits, or waited, for their account. */
  const wasHeld = ({ id }: Purchase): boolean => [...(told.get(id) ?? [])].some((key) => key.startsWith("hold:"));
  /** What has no price because of the owner's account, or did not have one until just now. */
  const heldPurchases = async (): Promise<Purchase[]> => (await openPurchases()).filter((purchase) => purchase.state === "on_hold" || (purchase.state !== "awaiting_approval" && wasHeld(purchase)));

  /** The agent that chose the item. Null when BrowserNet found it itself. */
  function pickerOf({ agentId }: Purchase): string | null {
    const theirs = helper();
    return agentId === TEXT_AGENT.id ? null : agentId === theirs?.agentId ? theirs.name : agentName(agentId);
  }

  /** The owner is told anew what waits for their account, for when they cannot have the texts about it. */
  async function forgetHolds(): Promise<void> {
    for (const { id, state: at } of await openPurchases()) {
      if (at !== "on_hold") continue;
      for (const key of told.get(id) ?? []) if (key.startsWith("hold:")) told.get(id)?.delete(key);
      state.linkUntil = null;
    }
  }

  /** Shop can take long to answer, and closing must not wait for that. */
  const statusOf = (from: StoreAccount): Promise<StoreAccountStatus> => untilAborted(from.status(), closing.signal);

  /** Texts a link that connects Shop from any device. `items` is what waits for it, the newest first. */
  async function sendLink(from: StoreAccount, why: LinkContext["why"], items: Purchase[], intro = ""): Promise<void> {
    if (connectPageUrl !== null) {
      state.linkUntil = clock() + PAGE_LINK_MS;
      return sayAboutShop(pageLinkText(connectPageUrl, { intro, why, items }));
    }
    // Whoever asks for a link has no use for the one before.
    const { signIn } = await untilAborted(from.connect({ onAnyDevice: true, isNew: why === "asked" || why === "trouble" }), closing.signal);
    state.linkUntil = null;
    if (signIn === null) return sayAboutShop(`${intro}${intro === "" ? "" : " "}${SAY.noLink}`);
    state.linkUntil = Date.parse(signIn.expiresAt);
    sayAboutShop(linkText({ signIn, minutes: minutesUntil(state.linkUntil), intro, why, items }));
  }

  /** Says what waits and what the owner can do about it. `wanted` is what they may have meant to look for. */
  async function sayWaiting(from: StoreAccount, onHold: Purchase[], { wanted = null, before = "" }: { wanted?: Search | null; before?: string } = {}): Promise<void> {
    const isConnected = (await statusOf(from)).state === "connected";
    if (wanted !== null) state.wanted = wanted;
    sayAboutShop(`${before}${waitingText(onHold, pickerOf, isConnected ? (onHold[0]?.hold?.message ?? "") : null, wanted?.query ?? null)}`);
  }

  const minutesUntil = (at: number): number => Math.max(1, Math.round((at - clock()) / 60_000));

  /** Tells the owner what their items wait for, once for each time that they were put on hold. The oldest comes first. */
  async function tellHeld(from: StoreAccount, onHold: Purchase[]): Promise<void> {
    const fresh = onHold.filter((purchase) => told.get(purchase.id)?.has(holdKey(purchase)) !== true);
    const [first] = fresh;
    if (first?.hold == null) return;
    const { state: at, connectedAt } = await statusOf(from);
    // Connected since then, so it goes on without them.
    if (at === "connected" && connectedAt !== null && Date.parse(connectedAt) > Date.parse(first.hold.since)) return;
    const intro = fresh.filter((purchase) => !wasHeld(purchase)).map((purchase) => pickedText(purchase, pickerOf(purchase))).join(" ");
    for (const purchase of fresh) isFirst(purchase.id, holdKey(purchase));
    const held = onHold.toReversed();
    if (at === "connected") {
      state.connection = connectedAt;
      return sayAboutShop(missingText(intro, first.hold.message, held));
    }
    // The page always works, and a link from hours ago is hard to find again.
    if (connectPageUrl === null && state.linkUntil !== null && state.linkUntil - clock() > LINK_LEAST_MS) return sayAboutShop(sameLinkText(intro, held));
    await sendLink(from, at === "expired" ? "ended" : "first", held, intro);
  }

  /** Somebody who comes back from Shop's page may be faster than the news that they approved. */
  async function statusSoon(from: StoreAccount): Promise<StoreAccountStatus> {
    const now = await statusOf(from);
    if (now.state === "connected" || !isLinkOut()) return now;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        unfollowNow();
        closing.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, approvalMs);
      const unfollowNow = from.onChange(done);
      closing.signal.addEventListener("abort", done);
    });
    closing.signal.throwIfAborted();
    return statusOf(from);
  }

  /** Says once for each connection that Shop is connected, if the owner was asked for it. False when there was nothing to say. */
  async function noteConnected({ connectedAt, expiresAt }: StoreAccountStatus): Promise<boolean> {
    if (state.connection !== null && state.connection === connectedAt) return false;
    const hadLink = state.linkUntil !== null;
    state.linkUntil = null;
    state.connection = connectedAt;
    // A YES that is on its way can still be about Shop.
    state.lastEndedAt = clock();
    const held = (await openPurchases()).filter((purchase) => wasHeld(purchase) && purchase.id !== state.question?.purchaseId);
    if (!hadLink && held.length === 0) return false;
    state.connectedAt = clock();
    sayAboutShop(connectedText(expiresAt === null ? null : minutesUntil(Date.parse(expiresAt)), held.length > 0 ? "price" : state.question !== null ? "question" : "nothing"));
    await remindAnew();
    return true;
  }

  /** After news that a YES could be meant for, the question counts as asked only now, and a YES from before it for nothing. */
  async function remindAnew(): Promise<void> {
    await remind();
    if (state.question === null) return;
    state.question.askedIn = state.question.messageId;
    Object.assign(state.question, { repeated: false, isChecked: false });
  }

  /** `linkUntil` is the link that the owner had when it happened. */
  async function followAccount(from: StoreAccount, event: StoreAccountEvent, linkUntil: number | null): Promise<void> {
    if (state.muted) return;
    const now = await statusOf(from);
    if (now.state === "connected") return void (await noteConnected(now));
    if (event === "link_ended") {
      // Never texted, or there is a new one by now.
      if (linkUntil === null || state.linkUntil !== linkUntil) return;
      state.linkUntil = null;
      const held = await heldPurchases();
      const hasRunOut = clock() >= linkUntil - 1_000;
      if (hasRunOut && held.length === 0) return;
      sayAboutShop(linkOverText(hasRunOut ? null : (now.problem ?? "The sign-in at Shop was stopped."), held));
      return remindAnew();
    }
    if (now.state !== "expired") return;
    const since = clock() - FOLLOWED_MS;
    const followed = await service.listPurchases(owner, { states: ["submitted", "handed_off", "confirmed"], limit: RECENT });
    if (followed.some((purchase) => !isPlayMoney(purchase) && purchase.order?.shipment?.status !== "delivered" && Date.parse(purchase.updatedAt) > since)) {
      say(blindText(connectPageUrl));
      if (connectPageUrl !== null) state.linkUntil = clock() + PAGE_LINK_MS;
      await remindAnew();
    }
  }

  /** A link to Shop's own page only works for as long as the BrowserNet that made it runs. */
  async function resumeLink(from: StoreAccount): Promise<void> {
    if (state.linkUntil === null || state.muted) return;
    const now = await statusOf(from);
    if (now.state === "connected") return void (await noteConnected(now));
    // Kept, so that whoever uses the page a day later still hears that it worked.
    if (connectPageUrl !== null) return;
    if (state.linkUntil <= clock()) {
      state.linkUntil = null;
      return;
    }
    await sendLink(from, "restarted", await heldPurchases());
    await remindAnew();
  }

  /** The owner says that they have seen to their account. */
  async function goOn(from: StoreAccount, held: Purchase[]): Promise<void> {
    const now = await statusSoon(from);
    if (now.state !== "connected") {
      await sendLink(from, "not_yet", held);
      return remindAnew();
    }
    const isNews = await noteConnected(now);
    // For what goes on by itself already, this changes nothing.
    for (const { id } of held) await service.retry(owner, id);
    if (isNews) return;
    state.connectedAt = state.lastEndedAt = clock();
    say(held.length > 0 ? SAY.gettingPrice : SAY.connected);
  }

  /** Deals with what the owner says about connecting Shop. False when the text is about something else. */
  async function answerAboutShop(text: string): Promise<boolean> {
    if (account === null || state.muted) return false;
    const said = readAboutShop(text);
    const word = readPlainWord(text);
    if (word === "stop" || (said === null && word !== "thanks" && word !== "help")) return false;
    const { question, connectedAt } = state;
    const held = (await heldPurchases()).filter(wasHeld);
    const onHold = held.filter(({ state: at }) => at === "on_hold");
    if (word === "yes" || word === "no") {
      const isAboutShop = state.messages.findLast(({ from }) => from === "browsernet")?.id === state.shopText;
      // Those answer the question, or what the agent has just said.
      if (question !== null || !(isAboutShop || (helper() === null && onHold.length > 0))) return false;
    }
    if (said === "link") {
      const now = await statusOf(account);
      if (now.state !== "connected") await sendLink(account, "asked", held);
      else if (question !== null) say(SAY.connectedAlready);
      else if (onHold.length > 0) await goOn(account, onHold);
      else say(held.length > 0 ? SAY.gettingPrice : SAY.connected);
      await remindAnew();
      return true;
    }
    if ((said === "code" || said === "other_code") && isLinkOut()) {
      // The same link again, because a new one would have another code than the page that the owner looks at. BrowserNet's own page has none.
      if (said === "code" || connectPageUrl !== null) await sendLink(account, "not_yet", held);
      else sayAboutShop(SAY.otherCode);
      await remindAnew();
      return true;
    }
    if (said === "drop" || said === "drop_named") {
      if (question !== null || turn !== null || held.length === 0) return false;
      const named = said === "drop" || held.length === 1 ? [0] : namedIn(text, held.map(itemWords));
      const item = named.length === 1 ? held[named[0] ?? 0] : undefined;
      if (item === undefined) {
        await sayWaiting(account, held);
        return true;
      }
      await drop(item.id);
      if (item.agentId === helper()?.agentId) note(`the owner dropped your purchase ${item.id} instead of seeing to their Shop account. It is over.`);
      if (state.search?.current?.purchaseId === item.id) state.search = null;
      const others = held.filter(({ id }) => id !== item.id);
      const reply = droppedText(item, others);
      if (others.length > 0) sayAboutShop(reply);
      else say(reply);
      return true;
    }
    const isWaiting = isLinkOut() || onHold.length > 0;
    if (said === "ready" && isWaiting) {
      await goOn(account, onHold);
      return true;
    }
    if (said === "ready") {
      // The owner says that they are done, and BrowserNet has noticed it first.
      if (connectedAt === null || clock() - connectedAt > JUST_CONNECTED_MS) return false;
      // Whoever says the very word again wants to be done with all of it.
      if (word === "done") state.connectedAt = null;
      if (question === null) say(state.search !== null || (await openPurchases()).length > 0 ? SAY.gettingPrice : SAY.connected);
      else sayQuestion(question, reminderText(await service.getPurchase(owner, question.purchaseId)));
      return true;
    }
    if (question !== null || !isWaiting) return false;
    if (word === "help") {
      if (onHold.length === 0) return false;
      sayAboutShop(helpWhileWaiting(onHold, helper()?.name ?? null));
      return true;
    }
    // An agent can answer the rest better, and fixed rules would search a store for it.
    if (word === "thanks" ? turn !== null || onHold.length === 0 : helper() !== null) return false;
    // Once Shop is connected, nothing goes on by itself, and the owner has to hear what is missing.
    if (onHold.length > 0 && (await statusOf(account)).state === "connected") await sayWaiting(account, onHold);
    else if (said === "trouble") await sendLink(account, "trouble", onHold);
    else sayAboutShop(word === "thanks" || said === "later" ? SAY.waitsForShop : SAY.aboutShop);
    return true;
  }

  /**
   * While something waits for the owner's account, they talk about that more than about anything else, and fixed
   * rules cannot tell such talk from a search. So only what is clearly one gives up the item. False for that.
   */
  async function answerWhileWaiting(from: StoreAccount, text: string, reading: Reading): Promise<boolean> {
    const { search } = state;
    const mine = isSearchOnHold ? search : null;
    const onHold = (await openPurchases()).filter((purchase) => purchase.state === "on_hold" && (wasHeld(purchase) || purchase.id === mine?.current?.purchaseId));
    if (onHold.length === 0) return false;
    let wanted: Search | null = null;
    switch (reading.kind) {
      case "start":
      case "stop":
        return false;
      case "no":
      case "cheaper":
      case "price":
        if (mine !== null) return false;
        break;
      case "refine":
        if (mine === null) break;
        if (isPlainTrait(reading.words)) return false;
        wanted = isQuestion(text) ? null : { ...mine.search, query: refined(mine.search.query, reading) };
        break;
      case "search":
        if (isClearlySearch(text)) return false;
        wanted = isQuestion(text) ? null : reading.search;
        break;
    }
    await sayWaiting(from, onHold, { wanted });
    return true;
  }

  /**
   * Keeps what this agent has got to see and has said, and nothing else. What BrowserNet said to the owner holds links
   * and their address, and what they said to BrowserNet alone can hold a code.
   */
  function remember(agentId: string, heard: Pick<Heard, "by" | "text">[]): void {
    const fresh = heard.map(({ by, text }) => ({ agentId, at: clock(), by, text: text.replace(/\s+/g, " ").trim().slice(0, MAX_HEARD_TEXT).replace(/[\uD800-\uDBFF]$/, "") }));
    state.heard = [...state.heard, ...fresh.filter(({ text }) => text !== "")].slice(-MAX_HEARD);
  }
  const heardIn = (texts: State["unanswered"]): Pick<Heard, "by" | "text">[] => texts.map(({ from, text }) => ({ by: from, text }));
  const earlierFor = (agentId: string): string => earlierContext(state.heard.filter((heard) => heard.agentId === agentId && clock() - heard.at < EARLIER_MS));

  /** Gives the agent all that waits for it, unless it is still busy with what came before. */
  function startTurn(): void {
    const agentOfOwner = helper();
    if (turn !== null || agentOfOwner === null || state.unanswered.length === 0 || closing.signal.aborted) return;
    const current = new AbortController();
    turn = current;
    const given = state.unanswered.length;
    const signal = AbortSignal.any([closing.signal, current.signal, AbortSignal.timeout(agentOfOwner.answerMs ?? HELPER_TIMEOUT_MS)]);
    const before = turnDone;
    const known = new Set<string>();
    knownToTurn = known;
    const notes = state.notes.length;
    const earlier = earlierFor(agentOfOwner.agentId);
    const said = async (): Promise<string> => {
      // An agent cannot be in two turns of one conversation, and the one that was called off may still be ending.
      await before;
      const theirs = await openPurchasesOf(agentOfOwner.agentId);
      state.before ??= theirs.map(({ id }) => id);
      for (const id of state.before) known.add(id);
      // Kept, so that what it finds from here on is not lost with a restart.
      void inTurn("could not note that a turn has begun", async () => undefined);
      const others = (await openPurchases()).filter((purchase) => purchase.agentId !== agentOfOwner.agentId && purchase.state === "on_hold" && wasHeld(purchase));
      const { question, linkUntil } = state;
      const isConnected = (await account?.status())?.state === "connected";
      const asked = question === null ? null : await service.getPurchase(owner, question.purchaseId);
      const open = asked?.state === "awaiting_approval" ? asked : null;
      const lines = state.unanswered.slice(0, given).map(({ from, text }) => (from === "owner" ? `The owner texts: ${text}` : `[BrowserNet: ${text} ${OFFER_ANOTHER}]`));
      const context = [
        ...(account === null ? [] : [accountContext(isConnected, linkUntil === null || !isLinkOut() ? null : connectPageUrl !== null ? "page" : minutesUntil(linkUntil))]),
        ...state.notes.slice(0, notes).map((text) => `[BrowserNet: ${text}]`),
        ...(state.search === null || isSearchOnHold || isSearchAsked() ? [] : [ownSearchContext(state.search.search, limit.currency)]),
        ...(open === null ? [] : [helperContext(open, open.agentId === agentOfOwner.agentId ? "theirs" : isSearchAsked() ? "browsernet" : "another")]),
        ...theirs.filter(({ id }) => id !== open?.id).map((purchase) => (purchase.state === "on_hold" ? holdContext(purchase.id, isConnected) : purchase.state === "awaiting_approval" ? nextContext(purchase) : pricingContext(purchase.id))),
        ...others.map((purchase) => otherHoldContext(purchase, pickerOf(purchase))),
      ];
      return agentOfOwner.answer([...context, ...lines].join("\n"), signal, () => {
        void inTurn("could not say that the agent is being woken", async () => {
          if (turn !== current) return;
          const texts = state.unanswered.slice(0, given);
          say(`${texts.some(({ isNo }) => isNo) ? `${SAY.turnedDown} ` : ""}${wakingText(agentOfOwner.name)}`);
          for (const waiting of texts) waiting.isNo = false;
          // Should it not come, the owner has to hear that, whatever they heard before.
          state.awaySaid = null;
        });
      }, earlier);
    };
    turnDone = said()
      .then(
        (text) => ({ text }),
        (error: unknown) => ({ error }),
      )
      .then((outcome) => {
        void inTurn("could not pass on what the agent said", async () => {
          if (turn === current) turn = null;
          // The owner called it off, and has been told so.
          if (current.signal.aborted) return;
          state.before = null;
          if ("error" in outcome && outcome.error instanceof HelperError && outcome.error.isReplaced) {
            await handOver();
            await progress();
            await remind();
            return startTurn();
          }
          const texts = state.unanswered.splice(0, given);
          if ("text" in outcome) {
            const answered = outcome.text.replace(CARD_NUMBER, "[removed]");
            remember(agentOfOwner.agentId, [...state.notes.splice(0, notes).map((text) => ({ by: "browsernet" as const, text })), ...heardIn(texts), { by: "agent", text: answered }]);
            state.awaySaid = null;
            const text = helperText(agentOfOwner.name, answered);
            if (text !== "") say(text);
            // What BrowserNet itself is looking for has been promised, so only something else in its place ends that.
            const hasFound = (await openPurchasesOf(agentOfOwner.agentId)).some(({ id }) => !known.has(id));
            if (hasFound && !isSearchOnHold) await giveWay();
          } else {
            remember(agentOfOwner.agentId, heardIn(texts));
            await failTurn(agentOfOwner, outcome.error, texts, known);
          }
          await progress();
          await remind();
          startTurn();
        });
      });
  }

  /** The agent has found something, so BrowserNet's own search ends. */
  async function giveWay(): Promise<void> {
    const current = state.search?.current ?? null;
    const isAsked = isSearchAsked();
    const purchase = current === null ? null : await service.getPurchase(owner, current.purchaseId);
    await endSearch();
    // Their answer can still come, and must not meet the next question.
    if (isAsked) state.isAnswerDue = true;
    else if (purchase !== null && wasHeld(purchase)) say(`I dropped ${itemOf(purchase)} for that.`);
  }

  /** Whether fixed rules can still make something of a text that has waited for the agent. */
  function isStale({ text, about }: State["unanswered"][number]): boolean {
    return about !== null && about !== state.question?.purchaseId && !isClearlySearch(text);
  }

  /** Whoever answers now gets what the one before has left. */
  async function handOver(): Promise<void> {
    const saidNo = state.unanswered.some(({ isNo }) => isNo);
    // What only the one before was told is about its own purchases.
    Object.assign(state, { notes: [], before: null, unanswered: state.unanswered.filter(({ from }) => from === "owner") });
    const last = state.unanswered.at(-1);
    if (saidNo) say(last === undefined ? `${SAY.turnedDown} Text me what you want instead.` : SAY.turnedDown);
    if (helper() !== null) return;
    state.unanswered = [];
    if (last === undefined) return;
    if (isStale(last)) say(SAY.sayAgain);
    else await answerByRules(last.text, () => null);
  }

  /** Whether the owner is being asked about what BrowserNet itself has found. */
  const isSearchAsked = (): boolean => state.question !== null && state.search?.current?.purchaseId === state.question.purchaseId;

  async function failTurn({ name, agentId }: TextHelper, error: unknown, texts: State["unanswered"], known: ReadonlySet<string>): Promise<void> {
    if (!(error instanceof HelperError)) report("the agent did not answer", error);
    const reason = error instanceof HelperError ? (error.isTheirs ? agentsReason(error.message) : theirWords(error.message, 300)) : error instanceof Error && error.name === "TimeoutError" ? "It took too long." : "Something went wrong between us.";
    const lastText = texts.findLast(({ from }) => from === "owner");
    const last = lastText?.text;
    const isAway = error instanceof HelperError && error.isAway;
    const saidNo = texts.some(({ isNo }) => isNo) ? `${SAY.turnedDown} ` : "";
    const open = await openPurchasesOf(agentId);
    const hasFound = open.some(({ id }) => !known.has(id));
    // What the owner has texted since then gets the answer.
    if (!hasFound && saidNo === "" && lastText !== undefined && isStale(lastText) && state.unanswered.length > 0) return;
    // Why it is not there is only news once.
    const isKnown = isAway && state.awaySaid === agentId;
    state.awaySaid = isAway ? agentId : null;
    // With a purchase on its way, a second search would only confuse.
    if (hasFound) return say(saidNo + helperTrouble(name, reason, "found"));
    // It waited all this time, but it was about the very item that they are still being asked about. A no buys nothing.
    // "Another one" is a no to what BrowserNet itself has found, and only the agent knows what it means for its own.
    if (last !== undefined && state.question !== null && lastText?.about === state.question.purchaseId && (isSlipOfNo(last) || (isSearchAsked() && readText(last, { asked: true, currency: limit.currency }).kind === "no"))) {
      if (!isKnown) say(saidNo + helperTrouble(name, reason, "found"));
      return no();
    }
    // Only the agent can say more about an item that it picked. A new search is another matter.
    const isAsked = open.some(({ id }) => id === state.question?.purchaseId);
    const isSearch = last !== undefined && readText(last, { asked: true, currency: limit.currency }).kind === "search" && (isAsked || isClearlySearch(last));
    const onHold = open.filter(({ state: at }) => at === "on_hold");
    // The owner can still drop it or get a link, and need not wait for the agent for that.
    if (account !== null && onHold.length > 0 && !isAsked && !isSearch) return sayWaiting(account, onHold, { before: `${saidNo}${isKnown ? "" : `${helperTrouble(name, reason, "found")} `}` });
    if (last === undefined || (lastText !== undefined && isStale(lastText)) || (open.length > 0 && !isSearch)) return say(saidNo + helperTrouble(name, isKnown ? "" : reason, "again"));
    if (!isKnown) say(saidNo + helperTrouble(name, reason, isAway ? "away" : "rules"));
    else if (saidNo !== "") say(SAY.turnedDown);
    // It waited for the agent all this time, so it cannot be an answer to anything new.
    await answerByRules(last, () => null);
  }

  /** So that the question is the last thing the owner reads, and a YES cannot be meant for what the agent said. */
  async function remind(): Promise<void> {
    const { question } = state;
    const last = state.messages.at(-1);
    if (question === null || last?.from !== "browsernet" || last.id === question.messageId) return;
    sayQuestion(question, reminderText(await service.getPurchase(owner, question.purchaseId)));
  }

  function hand(from: "owner" | "browsernet", text: string, isNo = false): void {
    if (from === "owner" || isNo) nudges = 0;
    if (from === "owner") {
      if (state.question !== null) Object.assign(state.question, { repeated: false, isChecked: false });
    } else if (!isNo && (nudges += 1) > MAX_NUDGES) return;
    state.unanswered.push({ from, text, about: state.question?.purchaseId ?? null, isNo });
    startTurn();
  }

  function callOffTurn(agentId: string): void {
    turn?.abort();
    turn = null;
    remember(agentId, heardIn(state.unanswered));
    Object.assign(state, { unanswered: [], before: null });
  }

  async function answer(text: string, shownFor: ShownFor): Promise<void> {
    if (state.question === null) state.isAnswerDue = false;
    if (state.wanted !== null && !state.muted && /^search[.!]?$/i.test(text.trim())) return startSearch(state.wanted);
    if (await answerAboutShop(text)) return;
    const agentOfOwner = helper();
    if (agentOfOwner === null || state.muted) return answerByRules(text, shownFor);
    const { question } = state;
    const word = question !== null && isSlipOfNo(text) ? "no" : readPlainWord(text);
    if (word === "help") return say(helpWith(agentOfOwner.name));
    if (word === "start") return answerByRules(text, shownFor);
    if (word === "stop" || word === "done") {
      callOffTurn(agentOfOwner.agentId);
      const theirs = await openPurchasesOf(agentOfOwner.agentId);
      const asked = theirs.find(({ id }) => id === question?.purchaseId) ?? null;
      for (const { id } of theirs) await drop(id);
      if (theirs.length > 0) note(`the owner has ended everything that was open. Called off: your ${theirs.length === 1 ? "purchase" : "purchases"} ${theirs.map(({ id }) => id).join(", ")}.`);
      if (word === "stop") return answerByRules(text, shownFor);
      await endSearch();
      return say(doneText(asked));
    }
    if (question !== null && (word === "yes" || word === "no") && (await hasCrossed(question, shownFor))) return;
    if (question !== null && word === "yes") return yes(shownFor);
    if (question !== null && word === "unclear") return say(SAY.plainAnswer);
    if (question !== null && word === "no") {
      const purchase = await service.getPurchase(owner, question.purchaseId);
      if (purchase.agentId !== agentOfOwner.agentId) return no();
      endQuestion();
      state.connectedAt = null;
      await drop(purchase.id);
      return hand("browsernet", `the owner said NO to your purchase ${purchase.id} (${JSON.stringify(itemWords(purchase))}), so it is called off.`, true);
    }
    if (question !== null && shownFor(question, "messageId") !== null) {
      const purchase = await service.getPurchase(owner, question.purchaseId);
      const mine = state.search?.current?.purchaseId === purchase.id ? state.search : null;
      if (isRejection(text, itemWords(purchase), mine?.search.query)) {
        if (mine !== null) await endSearch();
        else {
          endQuestion();
          await drop(purchase.id);
        }
        state.connectedAt = null;
        note(`the owner has turned down ${JSON.stringify(itemWords(purchase))}${purchase.agentId === agentOfOwner.agentId ? `, your purchase ${purchase.id}` : ""}. It is called off already.`);
        return hand("owner", text, true);
      }
    }
    // While a question is open, "ok" could be meant as a yes, so the agent has to look at it.
    if (word === "thanks" && question === null && turn === null) return say(SAY.thanks);
    hand("owner", text);
  }

  function sayNotThere(store: string | undefined): void {
    if (store !== undefined) say(`${notThereText(store, account !== null)}, so I am looking there.`);
  }

  async function answerByRules(text: string, shownFor: ShownFor): Promise<void> {
    const { question, search } = state;
    const isMine = question !== null && search !== null && search.current?.purchaseId === question.purchaseId;
    if (isMine) {
      const wanted = readChoice(text, search);
      if (wanted !== null) return choose(search, wanted);
    }
    const read = readText(text, { asked: question !== null, currency: limit.currency, ...(search !== null && (question === null || isMine) && { query: search.search.query }) });
    const said = read.kind === "search" ? readAboutShop(text) : null;
    // "Forget the socks" and "sí, listo" are no searches either while there is a question.
    const reading: Reading = question === null || said === null ? read : said === "drop" || said === "drop_named" ? { kind: isMine ? "done" : "no" } : said === "ready" ? { kind: "unclear" } : read;
    if (state.muted && reading.kind !== "start") return reading.kind === "stop" ? undefined : say(SAY.muted);
    if (question === null && search !== null && !isSearchOnHold && isImpatient(text)) return say(SAY.stillLooking);
    if (question !== null && (reading.kind === "yes" || reading.kind === "no") && (await hasCrossed(question, shownFor))) return;
    if (question === null && account !== null && (await answerWhileWaiting(account, text, reading))) return;
    if (said === "later") return say(SAY.takeYourTime);
    // Whoever picked the item, BrowserNet itself has checked the store.
    if (question !== null && (reading.kind === "question" || reading.kind === "search") && isAboutTrust(text)) return say(trustText(await service.getPurchase(owner, question.purchaseId)));
    // Nobody looks for "is it loud". They mean what they have just bought or turned down.
    if (question === null && (reading.kind === "search" || reading.kind === "refine") && isAboutItem(text)) return say(search !== null && !isSearchOnHold ? SAY.stillLooking : questionForAgent(helper()?.name ?? null, false));
    switch (reading.kind) {
      case "yes":
        return yes(shownFor);
      case "no":
        return no();
      case "options":
        return showOptions();
      case "help":
        return say(SAY.help);
      case "thanks":
        return say(SAY.thanks);
      case "unclear":
        return say(question === null ? SAY.empty : isMine ? SAY.unclear : SAY.unclearForAgent);
      case "question":
      case "cheaper":
      case "price":
      case "refine": {
        if (question !== null && !isMine) return say(tellTheAgent(agentName((await service.getPurchase(owner, question.purchaseId)).agentId)));
        if (search === null) return say(SAY.empty);
        if (reading.kind === "question") return say(questionForAgent(helper()?.name ?? null, question !== null));
        sayNotThere(reading.elsewhere);
        if (reading.kind === "cheaper") return cheaper(search);
        return reading.kind === "price" ? changePrices(search, reading.prices) : refine(search, reading);
      }
      case "empty":
        return say(state.messages.some(({ from }) => from === "browsernet") ? SAY.empty : `${SAY.hello} ${SAY.empty}`);
      case "done": {
        if (search === null) return say(SAY.nothingAsked);
        const asked = isMine ? await service.getPurchase(owner, question.purchaseId) : null;
        await endSearch();
        return say(doneText(asked));
      }
      case "stop":
        await endSearch();
        endQuestion();
        state.linkUntil = null;
        say(SAY.stopped);
        state.muted = true;
        return;
      case "start":
        say(SAY.started);
        if (!state.muted) return;
        state.muted = false;
        // The link from before may be over by now.
        await forgetHolds();
        return catchUp();
      case "elsewhere":
        return say(`${notThereText(reading.store, account !== null)}.${isMine ? ` ${SAY.stillOffered}` : ""}`);
      case "search":
        sayNotThere(reading.elsewhere);
        return startSearch(reading.search);
    }
  }

  async function tell(purchase: Purchase, isOld = false): Promise<void> {
    // What happens while the owner wants no texts is told when they are back.
    if (state.muted) return;
    const known = told.get(purchase.id) ?? new Set<string>();
    // The news itself must not be lost because nobody can say how the account is.
    const canFollow = account === null || purchase.order === null || (await statusOf(account).then(({ state: at }) => at === "connected", () => true));
    const fresh = newsOf(purchase, canFollow).filter(({ key }) => !known.has(key));
    if (fresh.length === 0) return;
    const estimates = [...known].filter((key) => key.startsWith("estimate:")).length;
    // A cancellation already names the refund that came with it, both it and the receipt name the order's number, and
    // word that something was sent names the estimate. An estimate such as "in 2 days" is another one every day.
    const has = (wanted: string): boolean => fresh.some(({ key }) => key === wanted);
    const isCovered = (key: string): boolean => (key.startsWith("refunded:") && has("cancelled")) || (key.startsWith(NUMBER_KEY) && (has("ordered") || has("cancelled"))) || (key.startsWith(ESTIMATE_KEY) && (estimates >= MAX_ESTIMATES || has("shipment:shipped") || has("shipment:delayed")));
    for (const { key, text } of fresh) {
      if (key.startsWith(ESTIMATE_KEY)) {
        // Only the latest one is kept, so that going back to an earlier day is news as well.
        for (const before of [...known]) if (before.startsWith(ESTIMATE_KEY)) known.delete(before);
        known.add(`estimate:${estimates + 1}`);
      }
      known.add(key);
      if (!isOld && !isCovered(key)) say(text);
    }
    // Moved to the end, so that the longest silent ones are forgotten first.
    told.delete(purchase.id);
    told.set(purchase.id, known);
  }

  function isFirst(id: string, key: string): boolean {
    const known = told.get(id) ?? new Set<string>();
    if (known.has(key)) return false;
    told.set(id, known.add(key));
    return true;
  }

  /** Everything that happened while nobody was listening. */
  async function catchUp(isOld = false): Promise<void> {
    for (const purchase of (await service.listPurchases(owner, { limit: RECENT })).toReversed()) {
      await tell(purchase, isOld);
      if (!isOld && (told.get(purchase.id)?.has("helper:open") === true || wasHeld(purchase))) tellNoPrice(purchase);
    }
  }

  /** What an agent would otherwise not notice, and nobody would tell the owner either: that an item has no price after all. */
  function tellNoPrice(purchase: Purchase): void {
    const { id, agentId, state: at, approval, failure } = purchase;
    if (at !== "failed" || approval !== null || failure === null || failure.code === "QUOTE_EXPIRED" || agentId === TEXT_AGENT.id || state.muted) return;
    const isHelpers = agentId === helper()?.agentId;
    // An agent sees that itself when it asked for the item in this turn. Others tell the owner in their own place.
    if (isHelpers ? turn !== null && !knownToTurn.has(id) : !wasHeld(purchase)) return;
    if (!isFirst(id, "no_price")) return;
    if (failure.code !== "ACCOUNT_NOT_READY") {
      if (isHelpers) return hand("browsernet", `there is no price for your purchase ${id}: ${failure.code}. The owner was not asked about it.`);
      return say(`I could not get a price for what ${agentNamed(agentName(agentId))} picked. ${theirWords(failure.message, 300)}`);
    }
    // Only the owner could have done something about that.
    if (isHelpers) note(`your purchase ${id} is over, because the owner's Shop account was not ready.`);
    say(wasHeld(purchase) ? SAY.waitedTooLong : theirWords(failure.message, 300));
  }

  /** For a question that ended without the owner's answer. That could otherwise meet the next question. */
  async function noteWithdrawn(purchase: Purchase): Promise<void> {
    const { events } = await service.audit(owner, purchase.id);
    const { actor, data } = events.findLast(({ type }) => type === "state.abandoned") ?? {};
    // A NO in the console is an answer.
    if (data?.["action"] === "declined") return;
    state.isAnswerDue = true;
    // What their own agent does while it answers them is part of its answer.
    if (state.muted || (turn !== null && purchase.agentId === helper()?.agentId)) return;
    say(withdrawnText(purchase, actor === "agent" ? agentName(purchase.agentId) : null));
  }

  /** Brings the question and the search in line with the purchases they are about, and asks what is next. */
  async function progress(): Promise<void> {
    const { question } = state;
    if (question !== null) {
      const purchase = await service.getPurchase(owner, question.purchaseId);
      if (purchase.state === "awaiting_approval") {
        isQuoting = false;
        return;
      }
      // It was decided in the console, it ran out, or it was called off.
      endQuestion();
      if (state.search?.current?.purchaseId === purchase.id) state.search = null;
      if (purchase.failure?.code === "QUOTE_EXPIRED") {
        state.isAnswerDue = true;
        say(SAY.expired);
      } else if (purchase.state === "abandoned") await noteWithdrawn(purchase);
    }
    isSearchOnHold = false;
    // BrowserNet was stopped while it looked for something within the limit.
    if (state.search !== null && state.search.current === null) takeBack(state.search);
    while (state.search?.current) {
      const { search } = state;
      const purchase = await service.getPurchase(owner, state.search.current.purchaseId);
      if (purchase.state === "draft" || purchase.state === "quoted") return;
      if (purchase.state === "on_hold") {
        isSearchOnHold = true;
        // From here on, it is about this one.
        const { over } = search;
        Object.assign(search, { over: null, priced: 0 });
        if (over !== null) await passOver(search, over);
        break;
      }
      if (purchase.state === "awaiting_approval") {
        search.failures = 0;
        // They were told that this one goes on, so it does.
        if (!wasHeld(purchase) && (await lookFurther(search, purchase))) continue;
        // The owner first hears what became of their last YES, or it looks as if that was for nothing.
        return (await isOnIt()) ? undefined : ask(purchase);
      }
      if (purchase.state !== "failed") {
        state.search = null;
      } else if (purchase.failure?.code === "ACCOUNT_NOT_READY" && search.over === null) {
        state.search = null;
        say(wasHeld(purchase) ? SAY.waitedTooLong : theirWords(purchase.failure.message, 300));
      } else {
        search.failures += 1;
        // The owner knows this one by name and waits for it. The others are passed over without a word.
        if (wasHeld(purchase)) say(noPriceText(purchase));
        await offerNext(search);
      }
    }
    // What the agent says about an item comes before the question about it.
    isQuoting = false;
    if (state.muted || turn !== null) return;
    const mine = state.search?.current?.purchaseId;
    const over = state.search?.over?.purchaseId;
    const [all, leftBehind]: [Purchase[], Purchase[]] = [[], []];
    for (const purchase of (await openPurchases()).toReversed()) (purchase.agentId === TEXT_AGENT.id && purchase.id !== mine && purchase.id !== over ? leftBehind : all).push(purchase);
    // BrowserNet stopped between asking for a price and noting that it did.
    for (const { id } of leftBehind) await callOff(id);
    for (const { id, agentId } of all) if (agentId === helper()?.agentId) isFirst(id, "helper:open");
    if (account !== null) await tellHeld(account, all.filter(({ state: at }) => at === "on_hold"));
    if (state.search !== null && !isSearchOnHold) return;
    const next = all.find(({ state: at }) => at === "awaiting_approval");
    isQuoting = next === undefined && all.some(({ agentId, state: at }) => agentId === helper()?.agentId && at !== "on_hold");
    if (next !== undefined && !(await isOnIt())) ask(next);
  }

  const unsubscribe = service.onChange(owner, (id) =>
    void inTurn("could not follow a purchase", async () => {
      const purchase = await service.getPurchase(owner, id);
      await tell(purchase);
      tellNoPrice(purchase);
      await progress();
      // News about one purchase must not stand between the question about another one and its answer.
      await remind();
    }),
  );
  const unfollow = account?.onChange((event) => {
    const { linkUntil } = state;
    void inTurn(
      "could not follow the Shop account",
      async () => {
        await followAccount(account, event, linkUntil);
        await progress();
      },
      () => say(SAY.trouble),
    );
  });
  void inTurn("could not catch up", async () => {
    // Old purchases are no news to somebody who opens this for the first time.
    await catchUp(!saved.success);
    if (account !== null) await resumeLink(account);
    startTurn();
    await progress();
  });

  const conversation: TextShopper["conversation"] = () => ({
    messages: structuredClone(state.messages),
    working: waiting > 0 || turn !== null || isQuoting || (state.search !== null && state.question === null && !isSearchOnHold),
    answeredBy: helper()?.name ?? null,
    phone: phone(),
  });

  /** Without what nobody else may read, and what to say about it. */
  function screened(text: string): { shown: string; problem: string | null } {
    if (holdsCode(text)) return { shown: "[removed]", problem: SAY.signInCode };
    const shown = text.replace(CARD_NUMBER, "[removed]");
    return { shown, problem: shown === text ? null : SAY.cardNumber };
  }

  async function handle(text: string, shownFor: ShownFor, id?: string): Promise<void> {
    const { shown, problem } = screened(text);
    if (id !== undefined) add("owner", shown, id);
    if (problem !== null) return say(problem);
    await answer(shown, shownFor);
  }

  /** The last text about Shop that this phone should have had by now and has not, as when it was connected only later. */
  function missedShopText(reached: PhoneText["shownFor"]): string | null {
    const last = state.messages.find(({ id }) => id === state.shopText);
    return last !== undefined && reached(last.id) === null && clock() - Date.parse(last.at) > ON_ITS_WAY_MS ? last.id : null;
  }

  function markTaken(id: string): void {
    state.taken.push(id);
    state.taken.splice(0, state.taken.length - MAX_TAKEN);
  }

  const announce = (text: string): Promise<void> =>
    inTurn("could not tell the owner something", async () => {
      if (state.muted) return;
      say(text);
      await remind();
    });

  return {
    conversation,
    welcome: () => announce(welcomeText()),
    announceAgent: (name, answers = null) => announce(agentConnectedText(name, connectionsUrl, answers ?? (helper() === null ? "rules" : "another"))),
    announceAwake: (name) => announce(agentAwakeText(name)),
    announceLoss: (name, answeredTexts) => announce(agentLostText(name, connectionsUrl, answeredTexts)),
    async receive({ text, seen: latest }) {
      const sentAt = clock();
      const seen = new Set(state.messages.slice(0, state.messages.findIndex(({ id }) => id === latest) + 1).map(({ id }) => id));
      // Shown at once, before its turn comes.
      add("owner", screened(text).shown);
      const shownFor: ShownFor = (question, which) => {
        const shownAt = seen.has(question[which]) ? state.messages.find(({ id }) => id === question[which])?.at : undefined;
        return shownAt === undefined ? null : sentAt - Date.parse(shownAt);
      };
      void inTurn(
        "could not answer a text",
        async () => {
          await handle(text, shownFor);
          await progress();
        },
        () => say(SAY.trouble),
      );
      return conversation();
    },
    async take({ id, text, shownFor }) {
      await inTurn(
        "could not answer a text from the phone",
        async () => {
          if (state.taken.includes(id)) return;
          if (text === null) {
            if (!state.muted) say(SAY.onlyText);
            await remind();
          } else {
            const missed = missedShopText(shownFor);
            await handle(text, (question, which) => shownFor(question[which]), id);
            if (missed !== null && missed === state.shopText) await forgetHolds();
            await progress();
          }
          // Not before it is done, so that a text that a shutdown cut off comes again.
          markTaken(id);
        },
        () => {
          say(SAY.trouble);
          markTaken(id);
        },
      );
      closing.signal.throwIfAborted();
    },
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async close() {
      unsubscribe();
      unfollow?.();
      closing.abort();
      await turnDone;
      await tail;
    },
  };
}
