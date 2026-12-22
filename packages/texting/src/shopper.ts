import { randomUUID } from "node:crypto";
import { type Actor, CatalogError, formatMoney, type PhoneStatus, type Product, type ProductCatalog, type Purchase, type PurchaseService, ServiceError, TEXT_AGENT, type TextLine } from "@browsernet/contracts";
import { HelperError, type TextHelper } from "./helper.ts";
import { readPlainWord, readText, refined, type Search } from "./read.ts";
import { type Candidate, NEW_STATE, type SearchState, type State, StateSchema } from "./state.ts";
import { helperContext, helperText, helperTrouble, helpWith, itemOf, newsOf, nothingFor, questionText, reminderText, SAY, searchText, tellTheAgent, theirWords } from "./wording.ts";

export interface TextShopperOptions {
  service: PurchaseService;
  catalog: ProductCatalog;
  owner: Actor;
  /** In minor units. No single purchase can cost more. */
  limit: { perPurchase: number; currency: string };
  /** The name that the owner gave an agent. */
  agentName: (id: string) => string;
  /** The owner's agent that answers. Without one, BrowserNet answers by fixed rules. */
  helper?: () => TextHelper | null;
  /** The connection to the owner's phone, for showing how it is. */
  phone?: () => PhoneStatus | null;
  /** Holds the owner's address and payment links, so it must be private to them. */
  store: { load(): Promise<unknown>; save(value: unknown): Promise<void> };
  clock?: () => number;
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
/** How many pages to look through for something that was not shown yet. */
const MAX_PAGES = 3;
/** "Cheaper" has to be worth another text. */
const CHEAPER = 0.8;
const CATALOG_TIMEOUT_MS = 25_000;
/** An agent may try several stores for one answer. */
const HELPER_TIMEOUT_MS = 4 * 60_000;
/** How often in a row BrowserNet gives the agent news to act on before the owner has said something again. */
const MAX_NUDGES = 3;
/** Nobody reads a new offer and answers it this fast, so such a YES was probably meant for the offer before. */
const TOO_FAST_MS = 5_000;
const JUST_ENDED_MS = 60_000;
/** A text that has not arrived by then was probably lost. */
const ON_ITS_WAY_MS = 30_000;
/** Longer than any phone number or price. Kept out even when it is no valid card number. */
const CARD_NUMBER = /\d(?:[ -]?\d){12,18}/g;

const defaultReport = (context: string, error: unknown): void => console.error(`[browsernet/texting] ${context}: ${error instanceof Error ? error.name : "unknown error"}`);

/**
 * Follows one conversation with the owner, one question at a time. It has no language model. The owner's own
 * agent answers when there is one, and fixed rules do otherwise. A yes, a no and a stop never reach the agent.
 */
export async function openTextShopper(options: TextShopperOptions): Promise<TextShopper> {
  const { service, catalog, owner, limit, agentName, helper = () => null, phone = () => null, store, clock = Date.now, report = defaultReport } = options;
  const agent: Actor = { kind: "agent", id: TEXT_AGENT.id };
  const saved = StateSchema.safeParse(await store.load());
  const state: State = saved.data ?? structuredClone(NEW_STATE);
  const told = new Map(state.told.map(([id, keys]) => [id, new Set(keys)]));
  const closing = new AbortController();
  /** The agent is at work. Whatever comes in the meantime waits for its next turn. */
  let turn: AbortController | null = null;
  let turnDone: Promise<void> = Promise.resolve();
  let nudges = 0;
  /** A store is working out the price of something that the agent picked. */
  let isQuoting = false;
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

  function sayQuestion(question: Question, text: string): void {
    say(text);
    question.messageId = state.messages.at(-1)?.id ?? "";
  }

  function endQuestion(): void {
    if (state.question !== null) state.lastEndedAt = clock();
    state.question = null;
  }

  function ask(purchase: Purchase): void {
    if (purchase.quoteHash === null) return;
    const mine = state.search?.current?.purchaseId === purchase.id ? state.search : null;
    const candidate = mine?.current?.candidate;
    const isHelpers = purchase.agentId === helper()?.agentId;
    state.question = { purchaseId: purchase.id, quoteHash: purchase.quoteHash, askedAt: clock(), repeated: false, messageId: "", askedIn: "" };
    sayQuestion(
      state.question,
      questionText(purchase, {
        agent: mine === null && !isHelpers ? agentName(purchase.agentId) : null,
        options: candidate?.options ?? [],
        hasChoices: candidate?.hasChoices ?? false,
        limit: mine?.search.maxPrice,
        also: mine !== null ? "rules" : isHelpers ? "helper" : null,
      }),
    );
    state.question.askedIn = state.question.messageId;
  }

  /** Lets go of a purchase that nobody has said yes to. One that has moved on by itself is left alone. */
  async function drop(id: string): Promise<void> {
    const { state: at } = await service.getPurchase(owner, id);
    try {
      if (at === "awaiting_approval") await service.decline(owner, id);
      else if (at === "draft" || at === "quoted") await service.cancel(owner, id);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
    }
  }

  async function endSearch(): Promise<void> {
    const current = state.search?.current;
    state.search = null;
    if (current == null) return;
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
    const { ceiling, seen, cursor } = search;
    const highest = Math.min(ceiling ?? Infinity, search.search.maxPrice ?? Infinity);
    const page = await catalog.search({ ...search.search, ...(highest < Infinity && { maxPrice: highest }), limit: PAGE, ...(cursor !== null && { cursor }) }, catalogSignal());
    search.candidates.push(...page.products.filter(({ id }) => !seen.includes(id)).flatMap((product) => toCandidate(product) ?? []));
    // A page with nothing to buy ends the search, or an odd catalog could keep it going for ever.
    search.cursor = page.products.length === 0 ? null : page.nextCursor;
  }

  /** Asks the store for the full price of an item. The question follows once the store has answered. */
  async function request(search: SearchState, candidate: Candidate): Promise<void> {
    const { merchantId, sku } = candidate;
    const reason = `You texted: ${theirWords(search.search.query, 200)}`;
    const { id } = await service.requestPurchase(agent, { merchantId, sku, quantity: 1, maxTotal: limit.perPurchase, reason }, `text-${randomUUID()}`);
    search.current = { purchaseId: id, candidate };
    search.choices = [];
    if (!search.seen.includes(candidate.productId)) search.seen.push(candidate.productId);
  }

  async function offerNext(search: SearchState, isFirst = false): Promise<void> {
    search.current = null;
    try {
      while (search.failures < MAX_FAILURES) {
        if (search.candidates.length === 0 && (isFirst || search.cursor !== null)) await fetchPage(search);
        isFirst = false;
        const candidate = search.candidates.shift();
        if (candidate === undefined) {
          state.search = null;
          return say(search.failures > 0 ? SAY.noPrice : `I found nothing more for ${searchText(search.search, limit.currency)}. Try other words.`);
        }
        try {
          return await request(search, candidate);
        } catch (error) {
          if (!(error instanceof ServiceError) || error.code !== "INVALID_REQUEST") throw error;
          search.failures += 1;
        }
      }
      state.search = null;
      say(SAY.noPrice);
    } catch (error) {
      const known = explain(error);
      if (known === null) throw error;
      state.search = null;
      say(known);
    }
  }

  function explain(error: unknown): string | null {
    if (error instanceof CatalogError) return theirWords(error.message, 300);
    if (error instanceof ServiceError) return error.code === "TOO_MANY_REQUESTS" || error.code === "TOO_MANY_WAITING" ? SAY.tooMany : null;
    return null;
  }

  async function startSearch(search: Search): Promise<void> {
    // With no offer open, a YES after this text can only be for what it finds, however fast it comes.
    if (state.question === null) state.lastEndedAt = null;
    await endSearch();
    // An agent's request stays open. It is asked about again when this search is over.
    endQuestion();
    state.search = { search, seen: [], candidates: [], cursor: null, current: null, choices: [], failures: 0 };
    await offerNext(state.search, true);
  }

  /** Searches again with other terms. The shown item stays on offer until there is something else to show. */
  async function lookAgain(before: SearchState, change: Pick<SearchState, "search" | "ceiling">, none: string): Promise<void> {
    const next: SearchState = { ...change, seen: before.seen, candidates: [], cursor: null, current: null, choices: [], failures: 0 };
    try {
      for (let page = 0; page < MAX_PAGES && next.candidates.length === 0 && (page === 0 || next.cursor !== null); page += 1) await fetchPage(next);
    } catch (error) {
      const known = explain(error);
      if (known === null) throw error;
      return say(known);
    }
    if (next.candidates.length === 0) return say(none);
    await endSearch();
    state.search = next;
    await offerNext(next);
  }

  async function cheaper(search: SearchState): Promise<void> {
    if (search.current === null) return say(SAY.stillLooking);
    const { quote } = await service.getPurchase(owner, search.current.purchaseId);
    if (quote === null) return say(SAY.stillLooking);
    const { subtotal, total } = quote.totals;
    const { minPrice, ...wanted } = search.search;
    // The next one probably costs as much to deliver, so the item has to make up for that too.
    const over = wanted.maxPrice === undefined ? 0 : Math.max(0, total - wanted.maxPrice);
    const ceiling = Math.floor(Math.min(subtotal * CHEAPER, subtotal - over));
    if (ceiling <= 0) return say(SAY.noneCheaper);
    await lookAgain(search, { search: { ...wanted, ...(minPrice !== undefined && minPrice <= ceiling && { minPrice }) }, ceiling }, SAY.noneCheaper);
  }

  async function changePrices(search: SearchState, prices: Pick<Search, "minPrice" | "maxPrice">): Promise<void> {
    const wanted: Search = { query: search.search.query, ...prices };
    if (state.question === null) return startSearch(wanted);
    await lookAgain(search, { search: wanted }, nothingFor(wanted, limit.currency));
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
    if (state.question === null) return startSearch(wanted);
    await lookAgain(search, { search: wanted, ...(search.ceiling !== undefined && { ceiling: search.ceiling }) }, nothingFor(wanted, limit.currency));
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

  async function yes(shownFor: ShownFor): Promise<void> {
    const { question, lastEndedAt } = state;
    if (question === null) return say(state.search === null ? SAY.nothingAsked : SAY.stillLooking);
    const purchase = await service.getPurchase(owner, question.purchaseId);
    const isTooFast = lastEndedAt !== null && (shownFor(question, "askedIn") ?? 0) < TOO_FAST_MS && question.askedAt - lastEndedAt < JUST_ENDED_MS;
    // While the agent is looking for something else, a YES could be for that.
    if (!question.repeated && (isTooFast || turn !== null) && purchase.quote !== null) {
      question.repeated = true;
      const { totals, currency, lines } = purchase.quote;
      sayQuestion(question, `${turn === null ? "That came right after my last text, so to" : "To"} be sure: reply YES again to buy ${theirWords(lines[0]?.title ?? "it", 100)} for ${formatMoney(totals.total, currency)}.`);
      question.askedIn = question.messageId;
      return;
    }
    if (state.search?.current?.purchaseId === question.purchaseId) state.search = null;
    endQuestion();
    try {
      await service.approve(owner, question.purchaseId, question.quoteHash);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      say(`Nothing was bought. ${theirWords(error.message, 300)}`);
    }
  }

  async function no(): Promise<void> {
    const { question, search } = state;
    if (question === null) return say(search === null ? SAY.nothingAsked : SAY.stillLooking);
    endQuestion();
    await drop(question.purchaseId);
    if (search?.current?.purchaseId !== question.purchaseId) return say(SAY.turnedDown);
    search.failures = 0;
    await offerNext(search);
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
      const lines = several.map(({ name, values }) => `${theirWords(name, 40)}: ${theirWords(values.map(({ label, available }) => (available === false ? `${label} (sold out)` : label)).join(", "), 400)}`);
      say(`${lines.join("\n")}\nReply with what you want, such as: ${theirWords(several[0]?.values[0]?.label ?? "", 60)}`);
    } catch (error) {
      const known = explain(error);
      if (known === null) throw error;
      say(known);
    }
  }

  /** The options named in a text such as "black, size 11". Null when any part of it is something else. Loosely, a part of a name will do. */
  function readChoice(text: string, { choices }: SearchState, isLoose = false): Candidate["options"] | null {
    const lower = (value: string): string => value.toLowerCase().replace(/\s+/g, " ").trim();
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
      const names = all.map(({ name, label }) => `${theirWords(name, 40)} ${theirWords(label, 60)}`).join(", ");
      if (next === null) return say(`${names} is not available. Reply with something else, or YES or NO for the one I showed you.`);
      endQuestion();
      await drop(current.purchaseId);
      search.current = null;
      await request(search, next);
    } catch (error) {
      const known = explain(error);
      if (known === null) throw error;
      say(known);
      if (search.current === null) state.search = null;
    }
  }

  /** Gives the agent all that waits for it, unless it is still busy with what came before. */
  function startTurn(): void {
    const agentOfOwner = helper();
    if (turn !== null || agentOfOwner === null || state.unanswered.length === 0 || closing.signal.aborted) return;
    const current = new AbortController();
    turn = current;
    const given = state.unanswered.length;
    const signal = AbortSignal.any([closing.signal, current.signal, AbortSignal.timeout(HELPER_TIMEOUT_MS)]);
    const before = turnDone;
    const known = new Set<string>();
    const said = async (): Promise<string> => {
      // An agent cannot be in two turns of one conversation, and the one that was called off may still be ending.
      await before;
      for (const { id } of await openPurchasesOf(agentOfOwner.agentId)) known.add(id);
      const { question } = state;
      const open = question === null ? null : await service.getPurchase(owner, question.purchaseId);
      const lines = state.unanswered.slice(0, given).map(({ from, text }) => (from === "owner" ? `The owner texts: ${text}` : `[BrowserNet: ${text}]`));
      return agentOfOwner.answer([...(open?.state === "awaiting_approval" ? [helperContext(open, open.agentId === agentOfOwner.agentId)] : []), ...lines].join("\n"), signal);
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
          const texts = state.unanswered.splice(0, given);
          if ("text" in outcome) {
            // From here on the conversation is about what the agent found.
            if (state.search !== null) await endSearch();
            const text = helperText(agentOfOwner.name, outcome.text.replace(CARD_NUMBER, "[removed]"));
            if (text !== "") say(text);
          } else {
            await failTurn(agentOfOwner, outcome.error, texts, known);
          }
          await progress();
          await remind();
          startTurn();
        });
      });
  }

  async function failTurn({ name, agentId }: TextHelper, error: unknown, texts: State["unanswered"], known: ReadonlySet<string>): Promise<void> {
    if (!(error instanceof HelperError)) report("the agent did not answer", error);
    const reason = error instanceof HelperError ? theirWords(error.message, 300) : error instanceof Error && error.name === "TimeoutError" ? "It took too long." : "Something went wrong between us.";
    const last = texts.findLast(({ from }) => from === "owner")?.text;
    const open = await openPurchasesOf(agentId);
    // With a purchase on its way, a second search would only confuse.
    if (open.some(({ id }) => !known.has(id))) return say(helperTrouble(name, reason, "found"));
    // Only the agent can say more about an item that it picked. A new search is another matter.
    const isAboutTheirs = open.some(({ id }) => id === state.question?.purchaseId) && last !== undefined && readText(last, { asked: true, currency: limit.currency }).kind !== "search";
    if (last === undefined || isAboutTheirs) return say(helperTrouble(name, reason, "again"));
    say(helperTrouble(name, reason, "rules"));
    // It waited for the agent all this time, so it cannot be an answer to anything new.
    await answerByRules(last, () => null);
  }

  const openPurchasesOf = async (agentId: string): Promise<Purchase[]> => (await service.listPurchases(owner, { states: ["draft", "quoted", "awaiting_approval"], limit: RECENT })).filter((purchase) => purchase.agentId === agentId);

  /** So that the question is the last thing the owner reads, and a YES cannot be meant for what the agent said. */
  async function remind(): Promise<void> {
    const { question } = state;
    const last = state.messages.at(-1);
    if (question === null || last?.from !== "browsernet" || last.id === question.messageId) return;
    sayQuestion(question, reminderText(await service.getPurchase(owner, question.purchaseId)));
  }

  function hand(from: "owner" | "browsernet", text: string): void {
    if (from === "owner") {
      nudges = 0;
      if (state.question !== null) state.question.repeated = false;
    } else if ((nudges += 1) > MAX_NUDGES) return;
    state.unanswered.push({ from, text });
    startTurn();
  }

  function callOffTurn(): void {
    turn?.abort();
    turn = null;
    state.unanswered = [];
  }

  async function answer(text: string, shownFor: ShownFor): Promise<void> {
    const agentOfOwner = helper();
    if (agentOfOwner === null || state.muted) return answerByRules(text, shownFor);
    const { question } = state;
    const word = readPlainWord(text);
    if (word === "help") return say(helpWith(agentOfOwner.name));
    if (word === "start") return answerByRules(text, shownFor);
    if (word === "stop" || word === "done") {
      callOffTurn();
      for (const { id } of await openPurchasesOf(agentOfOwner.agentId)) await drop(id);
      if (word === "stop") return answerByRules(text, shownFor);
      await endSearch();
      return say(SAY.done);
    }
    if (question !== null && (word === "yes" || word === "no") && (await hasCrossed(question, shownFor))) return;
    if (question !== null && word === "yes") return yes(shownFor);
    if (question !== null && word === "no") {
      const purchase = await service.getPurchase(owner, question.purchaseId);
      if (purchase.agentId !== agentOfOwner.agentId) return no();
      endQuestion();
      await drop(purchase.id);
      return hand("browsernet", `the owner said NO to your purchase ${purchase.id} (${JSON.stringify(itemOf(purchase))}), so it is called off. Offer them the next best thing, or ask what they want instead.`);
    }
    // While a question is open, "ok" could be meant as a yes, so the agent has to look at it.
    if (word === "thanks" && question === null && turn === null) return say(SAY.thanks);
    hand("owner", text);
  }

  async function answerByRules(text: string, shownFor: ShownFor): Promise<void> {
    const { question, search } = state;
    const isMine = question !== null && search !== null && search.current?.purchaseId === question.purchaseId;
    if (isMine) {
      const wanted = readChoice(text, search);
      if (wanted !== null) return choose(search, wanted);
    }
    const reading = readText(text, { asked: question !== null, currency: limit.currency, ...(search !== null && (question === null || isMine) && { query: search.search.query }) });
    if (state.muted && reading.kind !== "start") return reading.kind === "stop" ? undefined : say(SAY.muted);
    if (question !== null && (reading.kind === "yes" || reading.kind === "no") && (await hasCrossed(question, shownFor))) return;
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
        if (reading.kind === "question") return say(SAY.question);
        if (reading.kind === "cheaper") return cheaper(search);
        return reading.kind === "price" ? changePrices(search, reading.prices) : refine(search, reading);
      }
      case "empty":
        return say(SAY.empty);
      case "done":
        if (search === null) return say(SAY.nothingAsked);
        await endSearch();
        return say(SAY.done);
      case "stop":
        await endSearch();
        endQuestion();
        say(SAY.stopped);
        state.muted = true;
        return;
      case "start":
        say(SAY.started);
        if (!state.muted) return;
        state.muted = false;
        return catchUp();
      case "search":
        return startSearch(reading.search);
    }
  }

  function tell(purchase: Purchase, isOld = false): void {
    // What happens while the owner wants no texts is told when they are back.
    if (state.muted) return;
    const known = told.get(purchase.id) ?? new Set<string>();
    const fresh = newsOf(purchase).filter(({ key }) => !known.has(key));
    if (fresh.length === 0) return;
    // A cancellation already names the refund that came with it.
    const covered = fresh.some(({ key }) => key === "cancelled") ? "refunded:" : null;
    for (const { key, text } of fresh) {
      known.add(key);
      if (!isOld && (covered === null || !key.startsWith(covered))) say(text);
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
    for (const purchase of (await service.listPurchases(owner, { limit: RECENT })).toReversed()) tell(purchase, isOld);
  }

  /** Brings the question and the search in line with the purchases they are about, and asks what is next. */
  async function progress(): Promise<void> {
    const { question } = state;
    if (question !== null) {
      const purchase = await service.getPurchase(owner, question.purchaseId);
      if (purchase.state === "awaiting_approval") return;
      // It was decided in the console, or it ran out.
      endQuestion();
      if (state.search?.current?.purchaseId === purchase.id) state.search = null;
      if (purchase.failure?.code === "QUOTE_EXPIRED") say(SAY.expired);
    }
    while (state.search?.current) {
      const { search } = state;
      const purchase = await service.getPurchase(owner, state.search.current.purchaseId);
      if (purchase.state === "draft" || purchase.state === "quoted") return;
      if (purchase.state === "awaiting_approval") {
        search.failures = 0;
        return ask(purchase);
      }
      if (purchase.state !== "failed") {
        state.search = null;
      } else if (purchase.failure?.code === "ACCOUNT_NOT_READY") {
        state.search = null;
        say(theirWords(purchase.failure.message, 300));
      } else {
        search.failures += 1;
        await offerNext(search);
      }
    }
    // What the agent says about an item comes before the question about it.
    isQuoting = false;
    if (state.search !== null || state.muted || turn !== null) return;
    const all = (await service.listPurchases(owner, { states: ["draft", "quoted", "awaiting_approval"], limit: RECENT })).toReversed();
    const open = all.filter(({ state: at }) => at === "awaiting_approval");
    isQuoting = open.length === 0 && all.some(({ agentId }) => agentId === helper()?.agentId);
    // Left behind when BrowserNet stopped between asking for a price and noting that it did.
    for (const { id } of open.filter(({ agentId }) => agentId === TEXT_AGENT.id)) await drop(id);
    const next = open.find(({ agentId }) => agentId !== TEXT_AGENT.id);
    if (next !== undefined) ask(next);
  }

  const unsubscribe = service.onChange(owner, (id) =>
    void inTurn("could not follow a purchase", async () => {
      const purchase = await service.getPurchase(owner, id);
      tell(purchase);
      // The agent saw it fail when it was still at work, and otherwise thinks that the owner is being asked.
      const isNews = purchase.state === "failed" && purchase.approval === null && purchase.failure?.code !== "QUOTE_EXPIRED" && purchase.agentId === helper()?.agentId;
      if (isNews && turn === null && !state.muted && isFirst(id, "helper:failed")) {
        // Only the owner can do something about their account.
        if (purchase.failure?.code === "ACCOUNT_NOT_READY") say(theirWords(purchase.failure.message, 300));
        else hand("browsernet", `there is no price for your purchase ${id}: ${purchase.failure?.code ?? "it failed"}. The owner was not asked about it. Offer them something else.`);
      }
      await progress();
    }),
  );
  void inTurn("could not catch up", async () => {
    // Old purchases are no news to somebody who opens this for the first time.
    await catchUp(!saved.success);
    startTurn();
    await progress();
  });

  const conversation: TextShopper["conversation"] = () => ({
    messages: structuredClone(state.messages),
    working: waiting > 0 || turn !== null || isQuoting || (state.search !== null && state.question === null),
    answeredBy: helper()?.name ?? null,
    phone: phone(),
  });

  async function handle(text: string, shownFor: ShownFor, id?: string): Promise<void> {
    const clean = text.replace(CARD_NUMBER, "[removed]");
    if (id !== undefined) add("owner", clean, id);
    if (clean !== text) return say(SAY.cardNumber);
    await answer(clean, shownFor);
    await progress();
  }

  function markTaken(id: string): void {
    state.taken.push(id);
    state.taken.splice(0, state.taken.length - MAX_TAKEN);
  }

  return {
    conversation,
    async receive(text) {
      // Shown at once, before its turn comes.
      add("owner", text.replace(CARD_NUMBER, "[removed]"));
      void inTurn(
        "could not answer a text",
        () => handle(text, ({ askedAt }) => clock() - askedAt),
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
            await handle(text, (question, which) => shownFor(question[which]), id);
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
      closing.abort();
      await turnDone;
      await tail;
    },
  };
}
