import { minorDigits } from "@browsernet/contracts";

const WORDS = {
  yes: ["yes", "y", "yep", "yeah", "yup", "yes please", "yes buy it", "buy it", "👍"],
  no: ["no", "n", "nope", "nah", "no thanks", "next", "another", "another one", "👎"],
  options: ["options", "option"],
  done: ["done", "never mind", "nevermind", "forget it"],
  help: ["help", "info", "?"],
  // Phone companies have texts with these words stop everything from a number, so they mean the same here.
  stop: ["stop", "stopall", "stop all", "unsubscribe", "cancel", "end", "quit"],
  start: ["start", "unstop"],
  thanks: ["thanks", "thank you", "thanks a lot", "thx", "ty", "ok", "okay", "ok thanks", "cool", "great", "nice", "perfect", "awesome", "got it"],
} as const;
type Word = keyof typeof WORDS;

export interface Search {
  query: string;
  minPrice?: number;
  maxPrice?: number;
}

type Prices = Pick<Search, "minPrice" | "maxPrice">;

export type Reading =
  | { kind: Word }
  /** Something about the shown item that is neither a yes nor a no. Nobody may guess whether it is a yes. */
  | { kind: "unclear" }
  /** A question about the shown item. */
  | { kind: "question" }
  | { kind: "cheaper" }
  /** New limits for what is being looked for already. */
  | { kind: "price"; prices: Prices }
  /** More about what is being looked for, such as "in blue" or "a bigger one". */
  | { kind: "refine"; words: string; place: "before" | "after" }
  | { kind: "search"; search: Search }
  /** Only a price, or nothing that could be searched for. */
  | { kind: "empty" };

const MEANING = new Map<string, Word>(Object.entries(WORDS).flatMap(([kind, words]) => words.map((word) => [word, kind as Word] as const)));
/** They turn down what is shown only as far as fixed rules can tell. "Another one" can also mean one more. */
const NOT_ONLY_NO: ReadonlySet<string> = new Set(["next", "another", "another one"]);

/** In small letters, with everything out of it that does not change what it says. */
const plainOf = (text: string): string => text.toLowerCase().replaceAll("’", "'").replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "").replace(/\s+/g, " ").trim();
const withoutMarks = (plain: string): string => plain.replace(/[\s.,!]+$/, "").replace(/,/g, "");
const meaningOf = (plain: string): Word | undefined => MEANING.get(plain) ?? MEANING.get(withoutMarks(plain));

const AMOUNT = String.raw`(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?`;
const MARK = String.raw`[$€£]\s*`;
/** Without pounds, which are a weight in most searches. */
const UNIT = String.raw`\s*(?:dollars?|bucks|usd|eur|euros?|gbp|[$€£])(?![a-z])`;
/** An amount that can only be money. */
const MONEY = `(?:${MARK}${AMOUNT}(?:${UNIT})?|${AMOUNT}${UNIT})`;
/** A bare number after "under" is a price only where the text or the phrase ends, so that "under 30 inches" is none. */
const MONEY_OR_LAST = `(?:${MARK}${AMOUNT}(?:${UNIT})?|${AMOUNT}(?:${UNIT}|(?=\\s*(?:$|[,;!?]|\\.(?!\\d)))))`;
const AT_MOST = "(?:under|below|less than|no more than|not more than|up to|at most|max(?:imum)?(?: of)?|cheaper than|within)";
const AT_LEAST = "(?:over|above|more than|at least|min(?:imum)?(?: of)?|from)";

const BETWEEN = new RegExp(`(?:\\bbetween\\s+|\\bfrom\\s+)?${MONEY_OR_LAST.replaceAll("(?=\\s*(?:$|[,;!?]|\\.(?!\\d)))", "(?=\\s*(?:-|to|and)\\s*[$€£\\d])")}\\s*(?:-|to|and)\\s*${MONEY}`, "i");
const MOST = new RegExp(`\\b(?:for\\s+)?${AT_MOST}\\s+${MONEY_OR_LAST}`, "i");
const LEAST = new RegExp(`\\b${AT_LEAST}\\s+${MONEY}`, "i");
/** "$70 or less", and also a price on its own, which is what somebody wants to spend. */
const PLAIN = new RegExp(`(?:\\b(?:for|around|about)\\s+)?${MONEY}(?:\\s*(?:max|or less|or under|tops|budget))?`, "i");

const POLITE = /^(?:(?:hi|hey|hello|please|can you|could you|can i get|do you have|have you got|what about|how about|is there|find me|find|get me|buy me|buy|search for|search|look for|i am|i'm|looking for|i want|i need|i'd like|show me)(?:[\s,]+|$))+/i;

const setOf = (words: string): ReadonlySet<string> => new Set(words.split(" "));
/** Words that say nothing about what is wanted. */
const FILLER = setOf("a an the any some something anything one ones buy this that it its it's that's thats these those is are there here got have has do does you your can could will would i i'm i'd me my we find get show give see look want need like prefer please pls and or but just maybe hmm um well oh so way far too very bit little lot much for of to at on with be no nah nope thing item option options same kind bit still also hey hi hello");
const LESS = setOf("cheaper cheap cheapest cheaply affordable inexpensive pricey expensive less lower budget price prices priced cost costs money");
const OTHER = setOf("else different other others another next more similar alternative alternatives not don't dont");
const VAGUE = setOf("better nicer good bad best quality sure know idea think why what how when who really actually worth love hate cute ugly nice cool ok okay thanks thank interesting wait later yet now yes yeah");
const COLORS = setOf("black white gray grey silver gold red blue navy green teal yellow orange purple pink brown beige tan cream ivory maroon turquoise clear");
const TRAITS = new Set([...COLORS, ...setOf("small smaller medium large larger big bigger tiny huge long longer short shorter tall taller wide wider narrow slim slimmer thin thinner thick thicker light lighter dark darker heavy heavier soft softer quiet quieter loud louder warm warmer simple simpler plain fancy fancier xs s m l xl xxl size new used wooden metal glass leather plastic cotton wool ceramic steel wireless wired")]);

const ABOUT_IT = /^(?:(?:what|why|how|when|where|who|which|whose|is|are|does|do|did|will|would|should|has|was)\b|(?:can|could) (?:it|this|that|they|i)\b)/;
/** "in blue", "with a lid", "but without a handle". What comes before it only points at the shown item. */
const ADDITION = /^(?:(?:but|and|or|the|same|one|ones|it|this|that|something|anything|maybe|just|make|get)\s+)*((in|with|without|made of|made from|for|from|by)\s+.+)$/;
const ONE_OF_THEM = /^(?:(?:a|an|the|some|maybe|but|just|any)\s+)*(.+?)\s+(?:ones?|version)$/;

const wordsOf = (text: string): string[] => text.split(/[^\p{L}\p{N}'-]+/u).filter(Boolean);

/** Every pattern above has the whole and the fraction of each amount as neighbouring groups, and leaves out the ones that did not match. */
function amounts(match: RegExpExecArray, currency: string): number[] {
  const digits = minorDigits(currency);
  const found: number[] = [];
  for (let i = 1; i < match.length; i += 2) {
    const whole = match[i];
    if (whole === undefined) continue;
    const fraction = digits === 0 ? "" : (match[i + 1] ?? "").padEnd(digits, "0").slice(0, digits);
    found.push(Number(whole.replaceAll(",", "")) * 10 ** digits + Number(fraction || 0));
  }
  return found.filter(Number.isSafeInteger);
}

/** The search with more said about it. A new color takes the place of the one before. */
export function refined(query: string, { words, place }: { words: string; place: "before" | "after" }): string {
  const base = wordsOf(words).some((word) => COLORS.has(word))
    ? query
        .replace(/\s+in\s+(\p{L}+)$/iu, (all, word: string) => (COLORS.has(word.toLowerCase()) ? "" : all))
        .split(/\s+/)
        .filter((word) => !COLORS.has(word.toLowerCase()))
        .join(" ")
    : query;
  return (place === "before" ? `${words} ${base}` : `${base} ${words}`).replace(/\s+/g, " ").trim().slice(0, 200);
}

/** What a text says about the search that is under way. Null when it is about something else. `plain` is in small letters. */
function readFollowUp(plain: string, asked: boolean, query: string): Reading | null {
  const about = new Set(wordsOf(query.toLowerCase()));
  const said = wordsOf(plain);
  const telling = said.filter((word) => !FILLER.has(word));
  const compares = (word: string): boolean => LESS.has(word) || OTHER.has(word);
  // "cheap" in "something cheap" is a wish, even when "cheap headphones" are being looked for. In "cheap headphones" it only says that again.
  const namesIt = telling.some((word) => about.has(word) && !compares(word));
  const rest = telling.filter((word) => !about.has(word) || (compares(word) && !namesIt));
  const only = (...sets: ReadonlySet<string>[]): boolean => rest.length > 0 && rest.every((word) => sets.some((set) => set.has(word)));
  const says = (...words: string[]): boolean => words.some((word) => said.includes(word));

  if (/\btoo much\b/.test(plain) && rest.length === 0) return { kind: "cheaper" };
  if (only(LESS, OTHER)) {
    const dear = says("expensive", "pricey");
    if (dear ? says("too", "so", "less", "not", "very", "way") || !says("more") : !says("not", "more", "don't", "dont") && says("cheaper", "cheap", "cheapest", "affordable", "inexpensive", "less", "lower", "budget")) return { kind: "cheaper" };
    return rest.every((word) => OTHER.has(word)) ? { kind: "no" } : { kind: "unclear" };
  }
  if (says("else") && only(OTHER, new Set(["what", "what's"]))) return { kind: "no" };
  const isQuestion = asked && ABOUT_IT.test(plain);
  if (only(LESS, OTHER, VAGUE)) return { kind: isQuestion ? "question" : "unclear" };
  if (!asked && query === "") return null;

  const direct = plain.replace(POLITE, "").replace(/[\s.,;!?]+$/, "");
  const [, addition, link] = ADDITION.exec(direct) ?? [];
  if (addition !== undefined) {
    const added = wordsOf(addition).slice(1);
    // "in ear headphones" is a thing of its own.
    if (link !== "in" || added.length === 1 || added.some((word) => TRAITS.has(word) || word === "color")) return { kind: "refine", words: addition, place: "after" };
  }
  const traits = wordsOf(direct.replace(/\binstead$/, "")).filter((word) => !FILLER.has(word));
  if (traits[0] === "size" && traits.length === 2) return { kind: "refine", words: traits.join(" "), place: "after" };
  if (traits.length > 0 && traits.every((word) => TRAITS.has(word))) return { kind: "refine", words: traits.join(" "), place: "before" };
  const which = ONE_OF_THEM.exec(direct)?.[1];
  if (which !== undefined && wordsOf(which).length <= 3) return { kind: "refine", words: which, place: "before" };
  if (asked && telling.length === 0) return { kind: "unclear" };
  // "what about a teapot" starts like a question and is a new search.
  return isQuestion && direct === plain.replace(/[\s.,;!?]+$/, "") ? { kind: "question" } : null;
}

function readSearch(text: string, currency: string, asked: boolean, about: string): Reading {
  let rest = text;
  const take = (pattern: RegExp): number[] => {
    const match = pattern.exec(rest);
    if (match === null) return [];
    rest = `${rest.slice(0, match.index)} ${rest.slice(match.index + match[0].length)}`;
    return amounts(match, currency);
  };
  let [minPrice, maxPrice] = take(BETWEEN);
  if (maxPrice === undefined) {
    [maxPrice] = take(MOST);
    [minPrice] = take(LEAST);
    if (maxPrice === undefined && minPrice === undefined) [maxPrice] = take(PLAIN);
  }
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) [minPrice, maxPrice] = [maxPrice, minPrice];
  const query = rest
    .replace(/\s+/g, " ")
    .trim()
    .replace(POLITE, "")
    .replace(/^(?:a|an|some)\s+/i, "")
    .replace(/^(?:cheaper|cheapest)\s+(?!than\b)(?=\S)/i, "")
    .replace(/\s+([,.;!?])/g, "$1")
    .replace(/^[\s,.;!?-]+|[\s,.;!?-]+$/g, "")
    .slice(0, 200)
    .trim();
  const prices: Prices = { ...(minPrice !== undefined && { minPrice }), ...(maxPrice !== undefined && maxPrice > 0 && { maxPrice }) };
  if (Object.keys(prices).length > 0 && (asked || about !== "")) {
    // "cheaper, under $20" and "the mug for $20" are about what is being looked for already.
    const known = new Set(wordsOf(about.toLowerCase()));
    if (wordsOf(rest.trim().replace(POLITE, "").toLowerCase()).every((word) => FILLER.has(word) || LESS.has(word) || known.has(word))) return { kind: "price", prices };
  }
  // "something cheaper" names nothing that could be looked for, and a store would take it for a part of a name.
  if (wordsOf(query.toLowerCase()).every((word) => FILLER.has(word) || LESS.has(word))) return { kind: "empty" };
  return { kind: "search", search: { query, ...prices } };
}

/** What BrowserNet acts on by itself even when the owner's agent answers everything else. Null for all but the plainest words. */
export function readPlainWord(text: string): Exclude<Word, "options"> | null {
  const plain = plainOf(text);
  const known = meaningOf(plain);
  return known === undefined || known === "options" || NOT_ONLY_NO.has(withoutMarks(plain)) ? null : known;
}

/** `asked` says whether a question is waiting for a yes or a no, and `query` what is being looked for, if anything. */
export function readText(text: string, { asked, currency, query = "" }: { asked: boolean; currency: string; query?: string }): Reading {
  const plain = plainOf(text);
  const known = meaningOf(plain);
  if (known !== undefined) return { kind: asked && known === "thanks" ? "unclear" : known };
  if (asked && /^(?:yes|yep|yeah|yup|ok|okay|sure|y)\b/.test(plain)) return { kind: "unclear" };
  const search = readSearch(text.replaceAll("’", "'"), currency, asked, query);
  const isNo = asked && /^(?:no|nope|nah|n)\b/.test(plain);
  // A text with a price in it is about more than the shown item, unless the price is all it has.
  if (search.kind === "price" || (search.kind === "search" && (search.search.minPrice ?? search.search.maxPrice) !== undefined)) return isNo && search.kind === "search" ? { kind: "unclear" } : search;
  const followUp = readFollowUp(plain, asked, query);
  if (followUp !== null) return followUp;
  return isNo ? { kind: "unclear" } : search;
}
