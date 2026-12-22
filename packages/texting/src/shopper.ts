import { randomUUID } from "node:crypto";
import { type Actor, CatalogError, formatMoney, type Product, type ProductCatalog, type Purchase, type PurchaseService, ServiceError, TEXT_AGENT, type TextLine } from "@browsernet/contracts";
import { readText, refined, type Search } from "./read.ts";
import { type Candidate, NEW_STATE, type SearchState, type State, StateSchema } from "./state.ts";
import { newsOf, nothingFor, questionText, SAY, searchText, tellTheAgent, theirWords } from "./wording.ts";

export interface TextShopperOptions {
  service: PurchaseService;
  catalog: ProductCatalog;
  owner: Actor;
  /** In minor units. No single purchase can cost more. */
  limit: { perPurchase: number; currency: string };
  /** The name that the owner gave an agent. */
  agentName: (id: string) => string;
  /** Holds the owner's address and payment links, so it must be private to them. */
  store: { load(): Promise<unknown>; save(value: unknown): Promise<void> };
  clock?: () => number;
  report?: (context: string, error: unknown) => void;
}

export interface TextShopper extends TextLine {
  close(): Promise<void>;
}

const MAX_MESSAGES = 300;
const MAX_TOLD = 2_000;
const RECENT = 200;
const PAGE = 10;
const MAX_FAILURES = 4;
/** How many pages to look through for something that was not shown yet. */
const MAX_PAGES = 3;
/** "Cheaper" has to be worth another text. */
const CHEAPER = 0.8;
const CATALOG_TIMEOUT_MS = 25_000;
/** Nobody reads a new offer and answers it this fast, so such a YES was probably meant for the offer before. */
const TOO_FAST_MS = 5_000;
const JUST_ENDED_MS = 60_000;
/** Longer than any phone number or price. Kept out even when it is no valid card number. */
const CARD_NUMBER = /\d(?:[ -]?\d){12,18}/g;

const defaultReport = (context: string, error: unknown): void => console.error(`[browsernet/texting] ${context}: ${error instanceof Error ? error.name : "unknown error"}`);

/** Follows one conversation with the owner. It has no language model: fixed words, a search, one question at a time. */
export async function openTextShopper(options: TextShopperOptions): Promise<TextShopper> {
  const { service, catalog, owner, limit, agentName, store, clock = Date.now, report = defaultReport } = options;
  const agent: Actor = { kind: "agent", id: TEXT_AGENT.id };
  const saved = StateSchema.safeParse(await store.load());
  const state: State = saved.data ?? structuredClone(NEW_STATE);
  const told = new Map(state.told.map(([id, keys]) => [id, new Set(keys)]));
  const closing = new AbortController();
  let waiting = 0;
  let tail: Promise<void> = Promise.resolve();

  const save = (): Promise<void> => store.save({ ...state, told: [...told].slice(-MAX_TOLD).map(([id, keys]) => [id, [...keys]]) });

  /** One thing at a time, so that an answer always meets the question it was given to. */
  function inTurn(context: string, work: () => Promise<void>, onError?: () => void): void {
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
      }
    });
  }

  function add(from: "owner" | "browsernet", text: string): void {
    state.messages.push({ id: randomUUID(), at: new Date(clock()).toISOString(), from, text: text.slice(0, 4_000) });
    state.messages.splice(0, state.messages.length - MAX_MESSAGES);
  }
  const say = (text: string): void => add("browsernet", text);

  function endQuestion(): void {
    if (state.question !== null) state.lastEndedAt = clock();
    state.question = null;
  }

  function ask(purchase: Purchase): void {
    if (purchase.quoteHash === null) return;
    const mine = state.search?.current?.purchaseId === purchase.id ? state.search : null;
    const candidate = mine?.current?.candidate;
    state.question = { purchaseId: purchase.id, quoteHash: purchase.quoteHash, askedAt: clock(), repeated: false };
    say(questionText(purchase, { agent: mine === null ? agentName(purchase.agentId) : null, options: candidate?.options ?? [], hasChoices: candidate?.hasChoices ?? false, limit: mine?.search.maxPrice }));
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

  async function yes(): Promise<void> {
    const { question, lastEndedAt } = state;
    if (question === null) return say(state.search === null ? SAY.nothingAsked : SAY.stillLooking);
    const purchase = await service.getPurchase(owner, question.purchaseId);
    if (!question.repeated && lastEndedAt !== null && clock() - question.askedAt < TOO_FAST_MS && question.askedAt - lastEndedAt < JUST_ENDED_MS && purchase.quote !== null) {
      question.repeated = true;
      const { totals, currency, lines } = purchase.quote;
      return say(`That came right after my last text, so to be sure: reply YES again to buy ${theirWords(lines[0]?.title ?? "it", 100)} for ${formatMoney(totals.total, currency)}.`);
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

  async function answer(text: string): Promise<void> {
    const { question, search } = state;
    const isMine = question !== null && search !== null && search.current?.purchaseId === question.purchaseId;
    if (isMine) {
      const wanted = readChoice(text, search);
      if (wanted !== null) return choose(search, wanted);
    }
    const reading = readText(text, { asked: question !== null, currency: limit.currency, ...(search !== null && (question === null || isMine) && { query: search.search.query }) });
    if (state.muted && reading.kind !== "start") return reading.kind === "stop" ? undefined : say(SAY.muted);
    switch (reading.kind) {
      case "yes":
        return yes();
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
    if (state.search !== null || state.muted) return;
    const open = (await service.listPurchases(owner, { states: ["awaiting_approval"], limit: RECENT })).toReversed();
    // Left behind when BrowserNet stopped between asking for a price and noting that it did.
    for (const { id } of open.filter(({ agentId }) => agentId === TEXT_AGENT.id)) await drop(id);
    const next = open.find(({ agentId }) => agentId !== TEXT_AGENT.id);
    if (next !== undefined) ask(next);
  }

  const unsubscribe = service.onChange(owner, (id) =>
    inTurn("could not follow a purchase", async () => {
      tell(await service.getPurchase(owner, id));
      await progress();
    }),
  );
  inTurn("could not catch up", async () => {
    // Old purchases are no news to somebody who opens this for the first time.
    await catchUp(!saved.success);
    await progress();
  });

  const conversation: TextShopper["conversation"] = () => ({
    messages: structuredClone(state.messages),
    working: waiting > 0 || (state.search !== null && state.question === null),
  });

  return {
    conversation,
    async receive(text) {
      const clean = text.replace(CARD_NUMBER, "[removed]");
      add("owner", clean);
      inTurn(
        "could not answer a text",
        async () => {
          if (clean !== text) return say(SAY.cardNumber);
          await answer(clean);
          await progress();
        },
        () => say(SAY.trouble),
      );
      return conversation();
    },
    async close() {
      unsubscribe();
      closing.abort();
      await tail;
    },
  };
}
