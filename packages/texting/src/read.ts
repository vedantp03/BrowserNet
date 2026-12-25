import { minorDigits } from "@browsernet/contracts";

const WORDS = {
  yes: ["yes", "y", "yep", "yeah", "yup", "yes please", "yes buy it", "buy it", "sí", "si", "👍"],
  no: ["no", "n", "nope", "nah", "no thanks", "next", "another", "another one", "👎"],
  options: ["options", "option"],
  done: ["done", "never mind", "nevermind", "nvm", "forget it"],
  help: ["help", "info", "?"],
  // Phone companies have texts with these words stop everything from a number, so they mean the same here.
  stop: ["stop", "stopall", "stop all", "unsubscribe", "cancel", "end", "quit", "stop it", "please stop", "stop please", "stop texting", "stop texting me"],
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

/** The store that the owner would like, when BrowserNet cannot buy there. It is no part of what is looked for. */
interface Elsewhere {
  elsewhere?: string;
}

export type Reading =
  | { kind: Word }
  /** Something about the shown item that is neither a yes nor a no. Nobody may guess whether it is a yes. */
  | { kind: "unclear" }
  /** A question about the shown item. */
  | { kind: "question" }
  | (Elsewhere & { kind: "cheaper" })
  /** New limits for what is being looked for already. */
  | (Elsewhere & { kind: "price"; prices: Prices })
  /** More about what is being looked for, such as "in blue" or "a bigger one". */
  | (Elsewhere & { kind: "refine"; words: string; place: "before" | "after" })
  | (Elsewhere & { kind: "search"; search: Search })
  /** Nothing to look for but a store that BrowserNet cannot buy from. */
  | { kind: "elsewhere"; store: string }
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

const POLITE = /^(?:(?:(?:one|a) (?:last|more|other) thing(?=\s*(?:[,.:;!-]|(?:can|could|please|find|get|show|search|look|buy|i need|i want|i'm looking)\b))|last thing(?=\s*[,.:;!-])|also|actually|(?:ok|okay|and|so|then|now|next|sorry|thanks|thank you|great|cool|nice)(?=\s*,)|hi(?!\s+vis\b)|hey(?!\s+dude\b)|hello(?!\s+kitty\b)|please|can you|could you|can i get|do you have|have you got|what about|how about|is there|find me|find|get me|buy me|buy|search for|search|look for|try again(?=\s*(?:$|[,.:;!-]|(?:i|i'm|find|get|show|search|look|please|but|and|with)\b))|instead(?=[\s,]+(?:i|find|get|show)\b)|i am|i'm|looking for|i (?:(?:just|only|really) )?(?:want|need) to (?:buy|order|get|find)(?=\s+(?:a|an|some|the|my|new)\b)|i (?:want|wanted|need|needed)|i (?:just|only|really) (?:want|wanted|need|needed)(?!\s+to\b)|i'd like|show me)(?:[\s,]*[.:;!-]+\s+|[\s,]+|$))+/i;

/** Big stores that have their own checkout and are not on Shop. */
const ELSEWHERE = new Map([
  ["amazon", "Amazon"],
  ["walmart", "Walmart"],
  ["target", "Target"],
  ["ebay", "eBay"],
  ["etsy", "Etsy"],
  ["best buy", "Best Buy"],
  ["bestbuy", "Best Buy"],
  ["costco", "Costco"],
  ["temu", "Temu"],
  ["aliexpress", "AliExpress"],
  ["shein", "SHEIN"],
  ["ikea", "IKEA"],
  ["wayfair", "Wayfair"],
  ["home depot", "Home Depot"],
  ["lowe's", "Lowe's"],
  ["lowes", "Lowe's"],
]);
const STORE = `(${[...ELSEWHERE.keys()].join("|")})(?:\\.(?:com?\\.)?[a-z]{2,3}(?![a-z]))?`;
const OTHER_STORE = STORE.replace("(", "(?:");
const AT = "(?:from|on|at|off|via|through)\\s+(?:the\\s+(?!amazon))?";
const IDEALLY = "(?:if possible|if you can|preferred|preferably|ideally)";
const PREFER = "(?:(?:i(?:'d|\\s+would)?\\s+)?prefer(?:\\s+(?:it\\s+)?(?:from|on))?\\s+|(?<=\\b(?:preferably|ideally)[\\s,]+))";
const LEAD = "(?:^|[\\s,.;!?(-]{1,9})(?:(?:and|or|but|maybe|preferably|ideally|hopefully|if possible|just|only)[\\s,]+)*";
/** Only where the text or the phrase ends, so that "on amazon kindle" names no store. */
const PHRASE_ENDS = "(?=\\s*(?:$|[^\\p{L}\\p{N}\\s'-]|\\p{N}|(?:under|below|less than|up to|for|in|with|max|between|around|about|and|or|but|by)\\b))";
/** The first group holds a "not", and one of the others the name. */
const STORE_WISH = new RegExp(
  [
    `${LEAD}(?:(?:(not|never)\\s+)?${AT}${STORE}|${PREFER}${STORE}|${STORE}(?=[\\s,]+${IDEALLY}))` +
      `(?:\\s*(?:,|/|\\bor\\b|\\band\\b)\\s*(?:${AT})?${OTHER_STORE})*(?:[\\s,]+(?:${IDEALLY}|please|pls|plz|thanks|thank you|thx|today|tonight|now|only)\\b)*${PHRASE_ENDS}`,
    `${LEAD}(?:search|check|try|browse)\\s+${STORE}(?:\\s+for(?=\\s)|${PHRASE_ENDS})`,
    `^[^\\p{L}\\p{N}]*${STORE}[^\\p{L}\\p{N}]*$`,
  ].join("|"),
  "iu",
);

/** The text without the store that the owner would like, and that store. A store that they do not want is only left out. */
function withoutStore(text: string): { rest: string; store: string | undefined } {
  const match = STORE_WISH.exec(text);
  if (match === null) return { rest: text, store: undefined };
  const [all, not, ...names] = match;
  const name = names.find((found) => found !== undefined) ?? "";
  return { rest: `${text.slice(0, match.index)} ${text.slice(match.index + all.length)}`.trim(), store: not === undefined ? ELSEWHERE.get(name.toLowerCase()) : undefined };
}

/** The answer in a text that is nothing but answers and courtesies, such as "great, no thanks". */
function answerIn(plain: string): Word | "unclear" | undefined {
  const parts = plain.split(/[,.;!]+/).map((part) => part.trim().replace(POLITE, "")).filter((part) => !/^(?:(?:(?:one|a) )?(?:last|more|other) thing)?$/.test(part));
  const words = parts.map(meaningOf);
  if (words.length === 0 || words.includes(undefined)) return undefined;
  if (words.includes("stop")) return "stop";
  const [only = "thanks", ...others] = new Set(words.filter((word) => word !== "thanks"));
  return others.length > 0 ? "unclear" : only;
}

/** What somebody texts who has waited for a while. */
const IMPATIENT =
  /^(?:any (?:luck|news|updates?)|anything|still (?:there|looking|working|searching)(?: on it)?|(?:are )?you (?:still )?(?:there|looking|working)(?: on it)?|hello|hi|hey|well|so|updates?|how (?:long|much longer)(?: .*)?|what's taking .*|did you find .*|(?:have you )?found (?:anything|something|one|it))(?: yet)?$/;
export const isImpatient = (text: string): boolean => IMPATIENT.test(plainOf(text).replace(/[\s.,!?]+$/, ""));

const setOf = (words: string): ReadonlySet<string> => new Set(words.split(" "));
/** Words that say nothing about what is wanted. */
const FILLER = setOf("a an the any some something anything one ones buy this that it its it's that's thats these those is are there here got have has do does you your can could will would i i'm i'd me my we find get show give see look want need like prefer please pls and or but just only maybe hmm um well oh so way far too very bit little lot much for of to at on with be no nah nope thing item option options same kind bit still also hey hi hello");
const LESS = setOf("cheaper cheap cheapest cheaply affordable inexpensive pricey expensive less lower budget price prices priced cost costs money");
const OTHER = setOf("else different other others another next more similar alternative alternatives not don't dont");
const VAGUE = setOf("better nicer good bad best quality sure know idea think why what how when who really actually worth love hate cute ugly nice cool ok okay thanks thank interesting wait later yet now yes yeah");
const COLORS = setOf("black white gray grey silver gold red blue navy green teal yellow orange purple pink brown beige tan cream ivory maroon turquoise clear");
const TRAITS = new Set([...COLORS, ...setOf("small smaller medium large larger big bigger tiny huge long longer short shorter tall taller wide wider narrow slim slimmer thin thinner thick thicker light lighter dark darker heavy heavier soft softer quiet quieter loud louder warm warmer simple simpler plain fancy fancier xs s m l xl xxl size new used wooden metal glass leather plastic cotton wool ceramic steel wireless wired")]);

/** These also name something to look for: "wool", "a light", "orange". */
const THINGS = setOf("wooden metal glass leather plastic cotton wool ceramic steel gold silver light lighter cream orange short wired");
/** What belongs to a purchase or points at what was said before. After "I want", none of it is something to look for. */
const ABOUT_PURCHASE = setOf(
  "receipt receipts invoice warranty guarantee refund return returns discount coupon deal sale promo total tax taxes fee fees shipping delivery postage express free fast faster quick quickly soon sooner address date day days week weeks month months ago time today tomorrow tonight yesterday detail details info information description specs photo photos picture pictures pic pics image images video link links code codes review reviews rating ratings store stores shop shops seller sellers site website brand brands company color colors colour colours size sizes style styles model models type types quantity amount number person human someone agent help answer reply text message question surprise surprises gift wrapped wrapping packaging first second third last previous earlier before price prices priced cost costs money budget showed shown sent offered picked found yes no pay payment minute minutes moment sec secs second seconds hour hours break hand favor look list summary explanation comparison choice choices option options dimensions measurements monday tuesday wednesday thursday friday saturday sunday",
);

const ABOUT_IT = /^(?:(?:whats?|why|hows?|when|where|who|which|whose|is|are|does|do|did|will|would|should|has|was)\b|(?:can|could) (?:it|this|that|they|i)\b)/;
/** "is it wireless?" asks about the shown item, where "is there a wireless one?" wants another. */
const POINTS_AT_IT = /^(?:(?:(?:and|but|so) )?(?:is|are) (?:it|this|that|they|these|those)\b|(?:can you )?tell me (?:more )?about (?:it|this|that|them)\b|(?:any|what (?:do|are) the|how are the) reviews?\b)/;
/** "does it come in black?", "how big is it?" */
const ASKS_ABOUT_IT = /^(?:(?:how|when|where|why|what|who)\b.*\b)?(?:is|are|was|were|does|do|did|will|would|can|could|has|have) (?:it|this|that|they|these|those)\b/;
/** "in blue", "with a lid", "but without a handle". What comes before it only points at the shown item. */
const ADDITION = /^(?:(?:but|and|or|the|same|one|ones|it|this|that|something|anything|maybe|just|only|make|get)\s+)*((in|with|without|made of|made from|for|from|by)\s+.+)$/;
const ONE_OF_THEM = /^(?:(?:a|an|the|some|maybe|but|just|only|any)\s+)*(.+?)\s+(?:ones?|version)$/;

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
  const direct = plain.replace(POLITE, "").replace(/[\s.,;!?]+$/, "");
  if (!asked && query === "") {
    // "Only beige ones" goes on with something that is not known here, and a store would find anything beige for it.
    const which = /\bones?$/.test(direct) ? ONE_OF_THEM.exec(direct)?.[1] : undefined;
    const words = wordsOf(which ?? direct.replace(/^(?:(?:it|one|something|anything) )?in (?=\S+$)/, "")).filter((word) => !FILLER.has(word));
    const isTrait = words.length > 0 && words.every((word) => TRAITS.has(word)) && (which !== undefined || !words.some((word) => THINGS.has(word)));
    return isTrait ? { kind: "refine", words: words.join(" "), place: "before" } : null;
  }
  const [, addition, link] = ADDITION.exec(direct) ?? [];
  if (addition !== undefined) {
    const added = wordsOf(addition).slice(1);
    // "in ear headphones" is a thing of its own.
    if (link !== "in" || added.length === 1 || added.some((word) => TRAITS.has(word) || word === "color")) return { kind: "refine", words: addition, place: "after" };
  }
  if (asked && POINTS_AT_IT.test(plain) && !/\binstead\b/.test(plain)) return { kind: "question" };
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
    .replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u200D\uFE0F]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(POLITE, "")
    .replace(/^(?:a|an|some)\s+/i, "")
    .replace(/^(?:cheaper|cheapest)\s+(?!than\b)(?=\S)/i, "")
    .replace(/(?<=\S)\s+instead(?:\s+of\b.*)?[\s,.;!?]*$/i, "")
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

const UNWANTED = String.raw`^(?:(?:no|nope|sorry|ok|okay|actually|well|but|oh|hey|please)[\s,.!]+)*(?:i\s+)?(?:(?:really|just|actually)\s+)?(?:do not|don't|dont|did not|didn't|didnt)\s+(?:really\s+)?(want|need|like|ask for)\s+`;
const NOT_WANTED = new RegExp(UNWANTED, "i");
/**
 * "I don't want shoes, I wanted a beige mug": what they turn down, what leads over to the wish, and what they want.
 * With "to" in the first part it is a wish of its own: "I don't want to wait, I want it by Friday".
 */
const REFUSAL = new RegExp(
  UNWANTED +
    String.raw`((?:(?!\bto\b)[^.;!?]){1,80}?)([\s,.;!?-]+(?:(?:but|and|so|instead|rather|please|(?:can|could|would) you)[\s,]+)*` +
    String.raw`(?:i(?:'d| would)?\s+(?:(?:just|only|really|actually)\s+)?(?:want|wanted|need|needed|like|prefer|asked for|meant|said|(?:am|was) looking for)(?:\s+to\s+(?:buy|order|get|find))?|(?:i'?m )?looking for|(?:find|get|show)(?: me)?|(?:search|look) for))\s+(\S.*)$`,
  "i",
);
/** Nothing but the shown item: "that", "this one anymore". */
const ONLY_IT = /^(?:any of )?(?:it|this|that|these|those|them)(?: ones?| item| thing)?(?: any ?more| now| at all| though)?$/i;
/** "I want to pay now", "I want you to order it" and "show me how it works" ask for something to be done or said. */
const NO_THING = /^(?:to|you|your|where|how|what|when|why|which|who|if|whether)\b/i;
const POINTS_AT_ONE = /^(?:the|my|your|it|this|that|them|these|those)\b/i;

/** The parts of such a text. Null for all others, and for "I don't need the mug I wanted earlier", which names no wish. */
function refusalIn(text: string): { verb: string; refused: string; lead: string; wanted: string } | null {
  const [, verb, refused, lead, wanted] = REFUSAL.exec(text.replaceAll("’", "'").replace(/\s+/g, " ").trim()) ?? [];
  if (verb === undefined || refused === undefined || lead === undefined || wanted === undefined) return null;
  return /^\s*(?:[,.;!?-]|(?:but|and|so|instead|rather)\b)/i.test(lead) || ONLY_IT.test(refused) || !POINTS_AT_ONE.test(refused) ? { verb, refused, lead, wanted } : null;
}

/** These name nothing and describe nothing. */
const SMALL = setOf("in by from as if than then into out off up over under between not one two three four five");
const withoutPrice = (plain: string): string => [BETWEEN, MOST, LEAST, PLAIN].reduce((rest, pattern) => rest.replace(pattern, " "), plain);
/** The words that say what is wanted, without its price. With `isThing`, only those that name it, and not how it should be. */
const wishWords = (text: string, isThing: boolean): string[] =>
  wordsOf(withoutPrice(plainOf(text))).filter((word) => !/^\d+$/.test(word) && ![FILLER, SMALL, VAGUE, ABOUT_PURCHASE, ...(isThing ? [TRAITS, LESS, OTHER] : [])].some((set) => set.has(word)));

/** What somebody wants in place of what they turn down. Null for any other text, and empty when they name nothing that could be looked for. */
function wishInstead(text: string, query = ""): string | null {
  const wanted = refusalIn(text)?.wanted;
  if (wanted === undefined) return null;
  if (NO_THING.test(wanted)) return "";
  const known = new Set(wordsOf(query.toLowerCase()));
  // "I want it in blue" says more about the same, and "I want it by Friday" does not.
  const isIt = /^(?:it|this|that|them|these|those)\b/i.test(wanted);
  return wishWords(wanted, false).some((word) => !known.has(word) && (!isIt || TRAITS.has(word) || LESS.has(word))) ? wanted : "";
}

const isSameWord = (a: string, b: string): boolean => a === b || `${a}s` === b || a === `${b}s` || `${a}es` === b || a === `${b}es`;
/** What they want comes with the shown item or on top of it, or is the same in another form. */
const NOT_INSTEAD = /\b(?:too|also|as well|with (?:it|this|that|them|these|those)|ones?|version|kind)\b/;

/**
 * Whether a text turns down the shown item and names something else that they want in its place. It counts as a no only
 * where both are plain: a wrong one takes away what the owner may still want, and their agent understands the rest.
 */
export function isRejection(text: string, title: string, query = ""): boolean {
  const refusal = refusalIn(text);
  if (refusal === null) return false;
  const [refused, wanted] = [plainOf(refusal.refused), plainOf(refusal.wanted)];
  const isIn = (names: string, word: string): boolean => wordsOf(names.toLowerCase()).some((name) => isSameWord(name, word));
  const things = wishWords(wanted, true);
  if (things.length === 0 || NO_THING.test(wanted) || POINTS_AT_ONE.test(wanted) || NOT_INSTEAD.test(wanted) || things.some((word) => isIn(`${title} ${query}`, word))) return false;
  if (wordsOf(withoutPrice(`${refused} ${wanted}`)).some((word) => ABOUT_PURCHASE.has(word))) return false;
  const unwanted = wishWords(refused, true);
  if (unwanted.length > 0 && unwanted.every((word) => isIn(title, word))) return true;
  // "I don't want Monday, I said Friday" corrects something else. "A mug" can only be a thing to buy.
  if (!/^(?:a|an|some)\s/.test(wanted)) return false;
  // "I don't need that" may be about what their agent has just suggested on top.
  if (ONLY_IT.test(refused)) return refusal.verb.toLowerCase() !== "need";
  // "I don't want shoes, I wanted a mug" corrects what was shown. "I don't need batteries, I need a charger" may not.
  return unwanted.length > 0 && unwanted.length <= 3 && !POINTS_AT_ONE.test(refused) && /\b(?:wanted|needed|asked|meant|said|was|instead)\b/i.test(refusal.lead);
}

const ANSWERS = setOf([...WORDS.yes, ...WORDS.no.filter((word) => !NOT_ONLY_NO.has(word)), ...WORDS.thanks, "sure please do"].join(" "));
/** Whether there is a yes or a no in it, and nothing but answers and courtesies. */
const isOnlyAnswers = (plain: string): boolean => {
  const said = plain.match(/[\p{L}\p{N}']+|\p{Extended_Pictographic}/gu) ?? [];
  return said.every((word) => ANSWERS.has(word)) && said.some((word) => ["yes", "no"].includes(meaningOf(word) ?? ""));
};

/**
 * What BrowserNet acts on by itself even when the owner's agent answers everything else. Null for all but the
 * plainest words, and "unclear" for a yes or a no that is not plain enough to act on.
 */
export function readPlainWord(text: string): Exclude<Word, "options"> | "unclear" | null {
  const plain = plainOf(text);
  const known = meaningOf(plain);
  if (known !== undefined) return known === "options" || NOT_ONLY_NO.has(withoutMarks(plain)) ? null : known;
  if (isOnlyAnswers(plain)) return answerIn(plain) === "no" ? "no" : "unclear";
  // Phone companies would have only the plain word. Whoever writes more around it means it no less.
  return answerIn(plain) === "stop" ? "stop" : null;
}

const SELLER = "(?:site|website|store|shop|seller|place|company)";
/** What ends there is about the seller, and "a good shop vac" is not. */
const AND_NO_MORE = "(?=[\\s.,!?]*$)";
const ABOUT_TRUST = new RegExp(`\\b(?:trust(?:worthy)?|trusted(?! (?:brand|make|name))|legit(?:imate)?|scams?|scammers?|reputable|(?:is|are) (?:it|this|that|they|these) (?:a )?fake${AND_NO_MORE}|safe to (?:buy|order|pay)|(?:fake|reliable|safe|real|good|known) (?:online )?${SELLER}${AND_NO_MORE}|${SELLER} (?:fake|reliable|safe|real|good|known)${AND_NO_MORE}|heard of (?:it|this|them|that))\\b`);
/** The same without a question, where the words could be part of a search as well: "a trusted brand". */
const DOUBT = /\b(?:(?:never|not|haven't|havent) (?:even )?heard of|(?:don't|dont|do not|can't|cant|cannot) (?:really )?trust|(?:don't|dont|do not) (?:really )?know (?:this|that|the|them) ?(?:site|website|store|shop|seller|company)?$|(?:looks|seems|sounds|feels) (?:like )?(?:a |very |really |so |kinda |a bit )?(?:scam|scammy|sketchy|shady|fake|fishy|sus)\b)/;
/** Whether a text is about whether the store can be trusted, and not about the item. */
export function isAboutTrust(text: string): boolean {
  const plain = plainOf(text);
  return !HAS_PRICE.test(plain) && ((isQuestion(text) && ABOUT_TRUST.test(plain)) || DOUBT.test(plain));
}

/** Questions about why any of this is needed, and not about the item. */
const WHY = /^(?:(?:but|and|so|ok|okay|wait) )*(?:why|who|how(?! (?:about|much|many|long|big|soon|fast|good|is|are|does)\b)|do i (?:really )?(?:have|need) to|can i\b.* without|what(?:'s| is) this)\b/;
/** What does not work can only be the link. */
const TROUBLE = /\b(?:error|invalid|blank|broken|stuck|crash(?:es|ed)?|fail(?:s|ed)?|not (?:working|loading|opening)|isn't (?:working|loading|opening)|nothing happen(?:s|ed)|(?:doesn't|doesnt|does not|didn't|didnt|won't|wont) (?:work|load|open|connect|do anything))\b/;
/** Around "link" and "connect", these make up a request for a link and no search. */
const LINK_TALK = setOf(
  "link links connect reconnect connecting a an the my your me i i'm im you it it's its that this one is isn't isnt was has have not no can can't cant cannot could couldn't do don't dont does doesn't doesnt did didn't didnt won't wont would will how where where's wheres what what's whats which when again new another other fresh old last please pls plz send resend re-send sent give get got getting text need want lost find open opening opened work works working broken dead expired gone ran run out over to for from with by shop account and but so ok okay hey hi hello thanks yes yeah still try know click tap press there here nothing happens on up",
);
/** Around one of these, they say that the owner has seen to their account. */
const READY = setOf("allow allowed approve approved accepted connected reconnected linked authorized authorised confirmed done finished completed ready set worked works listo hecho added updated saved changed fixed corrected");
const READY_TALK = setOf("i i've ive i'm im have has had it it's its is that that's thats this just now already all think believe there you we we're were yes yeah yep yup ok okay alright so and cool great the a an my your shop account link code access page app address delivery new browsernet says said be good to go on in with thanks thank did done finally both what what's next sí si ya");
/** Around one of these, they say that the owner needs more time. */
const LATER = setOf("wait hold hang sec secs second seconds moment minute minutes min mins later soon brb tonight tomorrow busy driving yet trying doing");
const LATER_TALK = setOf("i i'll ill i'm im will do it that this on a an one couple few in for let me just please pls ok okay yes yeah sure so now not right am is give gimme need to be back and hey hmm um uh oh we'll of the at it's its still then when home have first until till");
/** What somebody says who has begun and seen nothing come of it. */
const DID_IT = /^(?:yes |yeah |but |well )*(?:i )?(?:already |just )*(?:i )?did(?: it| that| this| so)?(?: already| now| twice| again)?(?: (?:but|and) (?:nothing|it|still)\b.*)?$/;
const DROP_IT = /^(?:(?:ok|okay|no|actually|please|just|so) )*(?:(?:forget|drop|skip|cancel|remove)(?: about)? (?:it|that|this|them|the item|that one|this one)|skip|(?:i )?(?:don't|dont|do not) (?:want|need) (?:it|that|this|them)|(?:i )?changed my mind|not interested|no longer interested)(?: any ?more| now| then| please)*$/;
/** "Forget the socks", with what it names. */
const DROP_THE = /^(?:(?:ok|okay|no|actually|please|just) )*(?:forget|drop|skip|cancel|remove)(?: about)? (?:the|that|those|these|my) (.+)$/;
/** The one danger of a link with a code: that it is somebody else's. */
const OTHER_CODE = /\b(?:different|differs?|another|other|wrong|mismatch|no|not the same|isn't the same|isnt the same|(?:doesn't|doesnt|does not|didn't|don't|dont|do not|not) match(?:ing)?)\b/;
const ABOUT_ACCOUNT = /\b(?:shop|links?|connect(?:s|ed|ing|ion)?|reconnect|allow(?:s|ed|ing)?|approv(?:e|ed|al)|accounts?|log(?:ged|ging)? ?in|login|sign(?:ed|ing)? ?(?:in|up)|passwords?|legit|scam|phishing)\b/;
/** These describe things to buy as well, so they only count in a question. */
const MAYBE_ABOUT_ACCOUNT = /\b(?:codes?|safe|secure|trust|privacy|private|address(?:es)?)\b/;
const HAS_PRICE = new RegExp(MONEY, "i");
const WANTS = /^(?:(?:ok|okay|no|hey|hi|hello|actually|also|and|now|then|please|can you|could you) )*(?:(?:find|get|buy|show)(?: me)?|(?:search|look) for|(?:i'm |im |i am )?looking for|i(?:'d like| would like| want(?:ed)?| need(?:ed)?)|do you have|(?:what|how) about) (?:a|an|some) (?!(?:new )?(?:link|code|help|time|minute|moment|sec|second|break|hand|password|person|human)\b)\p{L}/u;
const ABOUT_SEARCH = /^(?:(?:what|how) about|do you have)\b/;

const SHOP_WORDS = new Map<string, "ready" | "drop" | "later">([
  ...[...WORDS.yes, "try again", "try it again", "retry", "check again", "look again", "go on", "continue"].map((word) => [word, "ready"] as const),
  ...[...WORDS.no.filter((word) => !NOT_ONLY_NO.has(word)), "never mind", "nevermind", "nvm"].map((word) => [word, "drop"] as const),
  ...["not now", "on it", "will do", "ok will do", "okay will do", "i will", "i'll do it", "ill do it", "working on it", "i'm working on it", "sure", "sure thing", "alright", "k"].map((word) => [word, "later"] as const),
]);

/**
 * What a text says while the owner has something to do about their Shop account. "Done" then means that they did
 * it, and not that everything should end. `other_code` is about a code that is not the one in our text, `drop_named`
 * names what to drop, `later` asks for time, and `talk` is anything else about the account. Null for everything else.
 */
export function readAboutShop(text: string): "link" | "trouble" | "ready" | "drop" | "drop_named" | "code" | "other_code" | "later" | "talk" | null {
  const plain = plainOf(text);
  const bare = withoutMarks(plain);
  const known = SHOP_WORDS.get(plain) ?? SHOP_WORDS.get(bare);
  if (known !== undefined) return known;
  if (DROP_IT.test(bare)) return "drop";
  if (DROP_THE.test(bare)) return "drop_named";
  if (DID_IT.test(bare)) return "ready";
  const said = wordsOf(plain);
  if (said.length === 0) return null;
  if (/\bcodes?\b/.test(plain) && OTHER_CODE.test(plain)) return "other_code";
  if (/^(?:what|which|where)\b.*\bcode\b/.test(plain)) return "code";
  if (said.some((word) => READY.has(word)) && said.every((word) => READY.has(word) || READY_TALK.has(word))) return "ready";
  if (said.some((word) => /^(?:links?|connect|reconnect|expired)$/.test(word)) && said.every((word) => LINK_TALK.has(word))) return "link";
  if (said.some((word) => LATER.has(word)) && said.every((word) => LATER.has(word) || LATER_TALK.has(word) || /^\d+$/.test(word))) return "later";
  if (HAS_PRICE.test(plain)) return null;
  if (TROUBLE.test(plain)) return "trouble";
  if (WHY.test(plain)) return "talk";
  return ABOUT_ACCOUNT.test(plain) || (MAYBE_ABOUT_ACCOUNT.test(plain) && (plain.includes("?") || ABOUT_IT.test(plain))) ? "talk" : null;
}

/** Which of these names a text such as "forget the socks" is about. */
export function namedIn(text: string, names: readonly string[]): number[] {
  const said = wordsOf(DROP_THE.exec(withoutMarks(plainOf(text)))?.[1] ?? "").filter((word) => word.length > 2);
  return names.flatMap((name, index) => (wordsOf(name.toLowerCase()).some((word) => said.includes(word)) ? [index] : []));
}

/** Whether a text can only be a wish for something new. Fixed rules would take any small talk for one. */
export function isClearlySearch(text: string): boolean {
  const instead = wishInstead(text);
  if (instead !== null) return HAS_PRICE.test(instead) || wishWords(instead, true).length > 0;
  const plain = plainOf(text);
  if (ABOUT_IT.test(plain) && !ABOUT_SEARCH.test(plain)) return false;
  return HAS_PRICE.test(plain) || /\S\s+instead\b/.test(plain) || WANTS.test(plain);
}

/** Whether a text asks something, so that it names nothing to look for. */
export const isQuestion = (text: string): boolean => text.includes("?") || ABOUT_IT.test(plainOf(text));

/** Whether a text asks about one certain item, so that there is nothing in it to look for even when none is on offer. */
export function isAboutItem(text: string): boolean {
  const plain = plainOf(text);
  return (POINTS_AT_IT.test(plain) || ASKS_ABOUT_IT.test(plain)) && !HAS_PRICE.test(plain) && !/\binstead\b/.test(plain);
}

/** Whether what was said about the item is nothing but how it should be, such as its color. */
export const isPlainTrait = (words: string): boolean => wordsOf(words.toLowerCase()).filter((word) => !FILLER.has(word)).every((word) => TRAITS.has(word) || word === "size" || word === "in" || /^\d+$/.test(word));

const SLIPS_OF_NO: ReadonlySet<string> = new Set(["npo", "nop", "nio", "noi", "nko", "nok", "nlo", "nol", "nmo", "bno", "mno", "noo", "nooo", "nno"]);

/** Whether two words differ by one letter that is missing, too many, wrong or in the wrong place. */
function isOneSlip(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let at = 0;
  while (at < a.length && a[at] === b[at]) at += 1;
  const [restA, restB] = [a.slice(at), b.slice(at)];
  return restA.slice(1) === restB || restA === restB.slice(1) || restA.slice(1) === restB.slice(1) || (restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2));
}

export const isSlipOfNo = (text: string): boolean => SLIPS_OF_NO.has(withoutMarks(plainOf(text)));

/**
 * A lone word that is a slip of the finger away from an answer. A no buys nothing, so it may be guessed where
 * nothing else fits. Everything near a yes is asked about again.
 */
function readSlip(plain: string): Reading | null {
  const word = withoutMarks(plain);
  if (SLIPS_OF_NO.has(word)) return { kind: "no" };
  if (isOneSlip(word, "cheaper")) return { kind: "cheaper" };
  return word !== "yeti" && (isOneSlip(word, "yes") || /^y+e+s+$/.test(word)) ? { kind: "unclear" } : null;
}

/** `asked` says whether a question is waiting for a yes or a no, and `query` what is being looked for, if anything. */
export function readText(text: string, { asked, currency, query = "" }: { asked: boolean; currency: string; query?: string }): Reading {
  const plain = plainOf(text);
  const known = meaningOf(plain);
  if (known !== undefined) return { kind: asked && known === "thanks" ? "unclear" : known };
  // Somebody who copies an example may copy its quotation marks too.
  const unquoted = text.replaceAll("’", "'").trim().replace(/^["“„](.+)["“”]$/s, "$1");
  const answer = answerIn(plainOf(unquoted));
  if (answer !== undefined) return { kind: asked && (answer === "yes" || answer === "thanks") ? "unclear" : answer };
  const slip = asked || isSlipOfNo(text) ? readSlip(plain) : null;
  if (slip !== null) return slip;
  if (asked && /^(?:yes|yep|yeah|yup|ok|okay|sure|y)\b/.test(plain)) return { kind: "unclear" };
  const instead = wishInstead(unquoted, query);
  if (instead === "") return { kind: asked ? "unclear" : "empty" };
  const { rest, store } = withoutStore(instead ?? unquoted);
  const reading = readWish(rest, { asked, currency, query });
  // "I don't want black" names nothing to look for, and what is on offer stays for as long as nobody is sure.
  if (asked && instead === null && reading.kind === "search" && NOT_WANTED.test(plain) && ![DROP_IT, DROP_THE].some((drops) => drops.test(withoutMarks(plain)))) return { kind: "unclear" };
  if (store === undefined) return reading;
  return reading.kind === "search" || reading.kind === "price" || reading.kind === "refine" || reading.kind === "cheaper" ? { ...reading, elsewhere: store } : { kind: "elsewhere", store };
}

/** What a text says that is neither an answer nor a word that BrowserNet knows. */
function readWish(text: string, { asked, currency, query }: { asked: boolean; currency: string; query: string }): Reading {
  const plain = plainOf(text);
  const search = readSearch(text, currency, asked, query);
  const isNo = asked && /^(?:no|nope|nah|n)\b/.test(plain);
  // A text with a price in it is about more than the shown item, unless the price is all it has.
  if (search.kind === "price" || (search.kind === "search" && (search.search.minPrice ?? search.search.maxPrice) !== undefined)) return isNo && search.kind === "search" ? { kind: "unclear" } : search;
  const followUp = readFollowUp(plain, asked, query);
  if (followUp !== null) return followUp;
  return isNo ? { kind: "unclear" } : search;
}
