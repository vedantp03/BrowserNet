import { describe, expect, it } from "vitest";
import { isAboutItem, isAboutTrust, isImpatient, isRejection, readPlainWord, readText, type Reading, refined } from "../src/read.ts";

const read = (text: string, asked = false): Reading => readText(text, { asked, currency: "USD" });
const search = (query: string, prices: { minPrice?: number; maxPrice?: number } = {}): Reading => ({ kind: "search", search: { query, ...prices } });

describe("answers", () => {
  it.each(["YES", "yes", " Yes. ", "y", "yep!", "Yes please", "yes, please", "Buy it", "👍", "👍🏽"])("takes %j for a yes", (text) => expect(read(text, true)).toEqual({ kind: "yes" }));
  it.each(["NO", "no.", "nope", "next", "No thanks", "👎"])("takes %j for a no", (text) => expect(read(text, true)).toEqual({ kind: "no" }));
  it.each(["yes but in blue", "yes if it is under $50", "yes, the red one", "no, the wireless keyboard", "ok", "sure", "okay go", "y not"])("does not guess what %j means", (text) => expect(read(text, true)).toEqual({ kind: "unclear" }));
  it.each([["STOP", "stop"], ["cancel", "stop"], ["Start", "start"], ["help", "help"], ["?", "help"], ["OPTIONS", "options"], ["never mind", "done"]])("knows %j", (text, kind) => expect(read(text, true)).toEqual({ kind }));
  it.each([["great, no thanks", "no"], ["one last thing, stop", "stop"], ['"stop"', "stop"], ["Great, thanks!", "thanks"], ["ok, cool. thanks", "thanks"], ["thanks, never mind", "done"]])("knows the answer in %j", (text, kind) => {
    for (const asked of [true, false]) expect(read(text, asked)).toEqual({ kind: asked && kind === "thanks" ? "unclear" : kind });
  });
  it.each(["great, yes", "Perfect, yes please", '"yes"', "yes, no", "ok, yes", "cool. buy it"])("asks again after %j, and does not look for it", (text) => expect(read(text, true)).toEqual({ kind: "unclear" }));
  it.each([["NPO", "no"], ["noo", "no"], ["Nop.", "no"], ["cheeper", "cheaper"], ["chepaer", "cheaper"], ["yws", "unclear"], ["yea", "unclear"], ["YESS", "unclear"]])("sees the slip in %j while something is on offer", (text, kind) => expect(read(text, true)).toEqual({ kind }));
  it.each(["box", "yeti", "nose", "lego", "toy"])("still looks for %j", (text) => expect(read(text, true)).toEqual(search(text)));
  it("sees a slip of a no even when nothing is on offer, because nobody looks for that", () => {
    expect(read("npo")).toEqual({ kind: "no" });
    expect(read("cheeper")).toEqual(search("cheeper"));
  });
  it("never takes a sentence with a yes in it for one", () => {
    for (const text of ["is it a yes", "say yes to the dress", "yesterday's news mug", "yes".repeat(3)]) expect(read(text, true).kind).not.toBe("yes");
  });
});

describe("with an agent that answers", () => {
  it.each([["YES", "yes"], [" Yes. ", "yes"], ["no", "no"], ["No, thanks!", "no"], ["👎", "no"], ["stop", "stop"], ["never mind", "done"], ["ok", "thanks"], ["?", "help"]] as const)("still acts on %j itself", (text, word) => expect(readPlainWord(text)).toBe(word));
  it.each(["another one", "Next.", "get me another one too", "something else", "I don't like it", "too expensive", "cheaper", "options", "yes but in blue", "no, a bigger one", "stop looking at blue ones"])("leaves %j to it", (text) => expect(readPlainWord(text)).toBeNull());
});

describe("follow-ups", () => {
  const follow = (text: string, query = "coffee mug"): Reading => readText(text, { asked: true, currency: "USD", query });
  const refine = (words: string, place: "before" | "after"): Reading => ({ kind: "refine", words, place });

  it.each(["cheaper please", "Cheaper", "something cheaper", "anything cheaper?", "a cheaper mug", "cheaper coffee mug", "too expensive", "that's too much", "less expensive", "no, cheaper", "can you find me something cheaper", "is there a cheaper one?"])("takes %j for a wish to pay less", (text) => expect(follow(text)).toEqual({ kind: "cheaper" }));
  it.each(["something else", "show me more", "show me another one", "what else do you have?", "I don't like it", "don't buy it"])("takes %j for a no", (text) => expect(follow(text)).toEqual({ kind: "no" }));
  it.each(["under $20", "cheaper, under $20", "the mug for $20", "how about under $20?"])("reads new limits in %j", (text) => expect(follow(text)).toEqual({ kind: "price", prices: { maxPrice: 2_000 } }));
  it.each<[string, Reading]>([
    ["in blue", refine("in blue", "after")],
    ["do you have it in red?", refine("in red", "after")],
    ["with a lid", refine("with a lid", "after")],
    ["size 11", refine("size 11", "after")],
    ["a black one", refine("black", "before")],
    ["bigger", refine("bigger", "before")],
    ["no, something quieter", refine("quieter", "before")],
  ])("adds %j to the search", (text, expected) => expect(follow(text)).toEqual(expected));
  it.each(["when does it arrive?", "is it dishwasher safe?", "what is it made of", "is it good quality?", "why?", "is it loud?", "is it wireless", "and is that black?", "any reviews?", "whats the return policy", "tell me more about it"])("knows that %j is a question", (text) => expect(follow(text)).toEqual({ kind: "question" }));
  it.each(["not cheaper", "more expensive", "maybe", "not sure", "not yet", "thanks", "hello"])("does not guess what %j means", (text) => expect(follow(text)).toEqual({ kind: "unclear" }));
  it.each<[string, Reading]>([
    ["wireless keyboard", search("wireless keyboard")],
    ["in ear headphones", search("in ear headphones")],
    ["what about a teapot", search("teapot")],
    ["cheap headphones", search("cheap headphones")],
    ["black t-shirt under $30", search("black t-shirt", { maxPrice: 3_000 })],
  ])("starts over with %j", (text, expected) => expect(follow(text)).toEqual(expected));

  it("hears a wish to pay less even when the search has such a word in it", () => {
    for (const text of ["cheaper", "something cheap", "cheaper headphones"]) expect(follow(text, "cheap headphones")).toEqual({ kind: "cheaper" });
    expect(follow("cheaper", "cheaper please")).toEqual({ kind: "cheaper" });
    expect(follow("cheap headphones", "cheap headphones")).toEqual(search("cheap headphones"));
  });

  it("puts a new color in the place of the one before", () => {
    expect(refined("coffee mug", { words: "blue", place: "before" })).toBe("blue coffee mug");
    expect(refined("blue coffee mug", { words: "in red", place: "after" })).toBe("coffee mug in red");
    expect(refined("coffee mug in red", { words: "green", place: "before" })).toBe("green coffee mug");
    expect(refined("coffee mug in red", { words: "with a lid", place: "after" })).toBe("coffee mug in red with a lid");
  });
});

describe("turning something down for something else", () => {
  it.each<[string, Reading]>([
    ["I dont want shoes, I wanted a beige mug", search("beige mug")],
    ["I dont want that anymore, instead I want a coffee mug under $20", search("coffee mug", { maxPrice: 2_000 })],
    ["No, I don’t want sandals. I only want a mug", search("mug")],
    ["i don't need a teapot but i need a kettle under $40", search("kettle", { maxPrice: 4_000 })],
    ["I didn't want shoes, I asked for a mug", search("mug")],
    ["I don't like this one, show me a Teapot", search("Teapot")],
    ["I don't want shoes, sandals or boots, I want a mug", search("mug")],
    ["dont want shoes, i want a mug", search("mug")],
    ["I don't need shoes, can you find me a mug", search("mug")],
    ["I don't want this I want to buy a mug", search("mug")],
    ["I don't want this, I want the Keychron K2", search("the Keychron K2")],
  ])("reads what is wanted in %j", (text, expected) => expect([read(text), read(text, true)]).toEqual([expected, expected]));

  it.each<[string, Reading["kind"]]>([
    ["I don't want black, I want a beige one", "refine"],
    ["only beige ones", "refine"],
    ["only black", "refine"],
    ["only in black", "refine"],
    ["I don't want it in black, I want it in blue", "refine"],
    ["I don't want this, I want a cheaper one", "cheaper"],
    ["I don't like this one, show me another", "no"],
  ])("goes on with the same search for %j", (text, kind) => expect(read(text, true).kind).toBe(kind));

  /** What is wanted there belongs to the purchase, or is nothing but a word or two about what was said before. */
  const NAMES_NOTHING = [
    "I don't need more info, I said yes",
    "I don't want another one, I want the one you showed me",
    "I don't want two, I only want one",
    "I don't need the details, show me the price",
    "I don't want express shipping, I want the free one",
    "I don't need it gift wrapped but I need a receipt",
    "I don't like waiting, I want fast shipping",
    "I don't want any surprises, I need the total price",
    "I don't want a warranty, I want it fast",
    "I don't want slow shipping, I want it by Friday",
    "I don't need that, I want to pay now",
    "I don't need that, I want to know if it's waterproof",
    "I don't want that, I want you to order it",
    "I don't need that, show me where to pay",
    "I don't need that, show me how it works",
    "I don't want Monday, I said Friday",
    "I don't need that, I need a minute",
  ];
  it.each(NAMES_NOTHING)("does not look for anything after %j", (text) => expect([read(text).kind, read(text, true).kind]).toEqual(["empty", "unclear"]));
  it.each(["I don't want black", "I don't need the mug I wanted earlier", "I don't want to spend over $50", "I don't want to wait, I want it by Friday"])("asks for a plain answer after %j while there is a question", (text) => expect(read(text, true).kind).toBe("unclear"));

  it.each<[text: string, title: string, query?: string]>([
    ["I dont want shoes, I wanted a beige mug", "Womens Platform Sandals", "only beige ones"],
    ["I dont want that anymore, instead I want a coffee mug under $20", "Desk Lamp"],
    ["No, I don’t want sandals. I only want a mug", "Beach Sandals", "sandals"],
    ["i don't need a teapot but i need a kettle under $40", "Teapots, set of two"],
    ["I don't like this one, show me a Teapot", "Desk Lamp"],
    ["I don't want this I want a mug", "Desk Lamp"],
    ["I don't want sandals. I only want mugs", "Beach Sandals"],
  ])("takes %j for a no to %j", (text, title, query) => expect(isRejection(text, title, query)).toBe(true));

  it.each<[text: string, title: string, query?: string]>([
    ...NAMES_NOTHING.map((text): [string, string] => [text, "Keyboard one"]),
    ["I don't want black, I want a beige one", "Coffee Mug, black", "coffee mug"],
    ["I don't want the warranty, I just want the keyboard", "Keyboard one"],
    ["I don't need it today but I need a mouse too", "Keyboard one"],
    ["I don't need the mug I wanted earlier", "Keyboard one"],
    ["I don't need the case, I need a cable", "Keyboard one"],
    ["I don't need batteries, I need a charger", "Keyboard one"],
    ["I don't like the color, I want a blue keyboard", "Keyboard one"],
    ["I don't want this, I want a coffee mug", "Beach Sandals", "coffee mug"],
    ["I don't want this, I want a refund", "Keyboard one"],
    ["I don't want to wait, I want it by Friday", "Keyboard one"],
    ["I don't want it to break, is it sturdy?", "Keyboard one"],
    ["is it something I don't want?", "Keyboard one"],
    ["I want a mug I don't need to wash by hand", "Keyboard one"],
    ["I don't want a gift receipt", "Keyboard one"],
    ["I want this one, I don't want another", "Keyboard one"],
    ["I don't want this", "Keyboard one"],
    ["I don't need a keyboard, show me how it works", "Keyboard one"],
    ["I don't want Example Way, I said Orlando", "Keyboard one"],
    ["I don't want UPS, I said FedEx", "Keyboard one"],
    ["I don't need a lecture, I asked for dimensions", "Keyboard one"],
    ["I don't want those, I want Apple Pay", "Keyboard one"],
    ["I don't need that, I need batteries", "Keyboard one"],
    ["I don't need that, I need a case", "Keyboard one"],
    ["yes, I want it", "Keyboard one"],
  ])("does not take %j for a no to %j", (text, title, query) => expect(isRejection(text, title, query)).toBe(false));
});

describe("a first text", () => {
  it.each(["Try again I only want beige ones", "only beige ones", "just the black ones", "beige ones", "a smaller one", "the light ones", "beige", "in blue"])("names nothing to look for in %j", (text) => expect(read(text).kind).toBe("refine"));
  it.each<[string, string]>([
    ["a glass", "glass"],
    ["wool", "wool"],
    ["I need a light", "light"],
    ["black light", "black light"],
    ["a cream", "cream"],
    ["The Big Short", "The Big Short"],
    ["Orange is the new black", "Orange is the new black"],
    ["Only Murders in the Building poster", "Only Murders in the Building poster"],
    ["beige running shoes", "beige running shoes"],
    ["Try Again Aaliyah vinyl", "Try Again Aaliyah vinyl"],
    ["I just want to pet dogs shirt", "I just want to pet dogs shirt"],
    ["I just want to buy a mug", "mug"],
  ])("is a search in %j", (text, query) => expect(read(text)).toEqual(search(query)));
});

describe("small talk while the owner waits", () => {
  it.each(["any luck?", "still looking?", "Hello?", "are you there", "anything yet?", "how long will it take", "did you find one?"])("knows %j", (text) => expect(isImpatient(text)).toBe(true));
  it.each(["blue lamp", "anything in blue", "hello kitty mug", "still life painting", "how about a lamp?"])("does not take %j for that", (text) => expect(isImpatient(text)).toBe(false));
});

describe("searches", () => {
  it.each<[string, Reading]>([
    ["wireless keyboard under $70", search("wireless keyboard", { maxPrice: 7_000 })],
    ["Find me a quiet wireless keyboard under 70 dollars", search("quiet wireless keyboard", { maxPrice: 7_000 })],
    ["keyboard under 70", search("keyboard", { maxPrice: 7_000 })],
    ["under $70, wireless keyboard", search("wireless keyboard", { maxPrice: 7_000 })],
    ["backpack for less than $1,299.50 with wheels", search("backpack with wheels", { maxPrice: 129_950 })],
    ["mug between $10 and $25", search("mug", { minPrice: 1_000, maxPrice: 2_500 })],
    ["mug $10-$25", search("mug", { minPrice: 1_000, maxPrice: 2_500 })],
    ["mug between 25 and 10 dollars", search("mug", { minPrice: 1_000, maxPrice: 2_500 })],
    ["watch over $100", search("watch", { minPrice: 10_000 })],
    ["watch over $100 under $200", search("watch", { minPrice: 10_000, maxPrice: 20_000 })],
    ["coffee mug $20", search("coffee mug", { maxPrice: 2_000 })],
    ["coffee mug for $20 or less", search("coffee mug", { maxPrice: 2_000 })],
    ["I need some running shoes size 11", search("running shoes size 11")],
  ])("reads %j", (text, expected) => expect(read(text)).toEqual(expected));

  it.each<[string, string]>([
    ["One last thing, can you find me a mug for less than 20.", "mug"],
    ["one more thing. find me a lamp", "lamp"],
    ["one last thing can you find me a lamp", "lamp"],
    ["Also, find me a lamp", "lamp"],
    ["ok, i need a lamp", "lamp"],
    ['"MagSafe case for iPhone 16 under $60"', "MagSafe case for iPhone 16"],
    ["\u201cblue lamp\u201d", "blue lamp"],
  ])("leaves out of %j what is not about the item", (text, query) => expect(read(text)).toMatchObject({ kind: "search", search: { query } }));
  it.each(["ok computer vinyl", "hello kitty mug", 'monitor 27"', "hi-vis vest", "hi vis vest", "hey dude shoes", "one more thing t-shirt", "last thing he told me novel", "book on the amazon", "and yet it moves poster"])("looks for all of %j", (text) => expect(read(text)).toEqual(search(text)));

  it.each<[string, string, string]>([
    ["One last thing, can you find me a mug for less than 20. Preferably amazon", "mug", "Amazon"],
    ["mug from amazon under $20", "mug", "Amazon"],
    ["shoes at Target for running", "shoes for running", "Target"],
    ["get me a lamp on Amazon.com please", "lamp", "Amazon"],
    ["a desk, ideally from ikea if possible", "desk", "IKEA"],
    ["lamp from best buy or walmart", "lamp", "Best Buy"],
    ["mug from amazon pls", "mug", "Amazon"],
    ["mug from amazon today, thanks", "mug", "Amazon"],
    ["mug from amazon \u{1F64F}", "mug", "Amazon"],
    ["mug from amazon in blue", "mug in blue", "Amazon"],
    ["mug from amazon.co.uk", "mug", "Amazon"],
    ["search amazon for a mug", "mug", "Amazon"],
    ["can you check ebay for a mug", "mug", "eBay"],
    ["mug, amazon if possible", "mug", "Amazon"],
    ["I need a mug. I prefer amazon", "mug", "Amazon"],
  ])("notices the other store in %j", (text, query, elsewhere) => expect(read(text)).toMatchObject({ kind: "search", search: { query }, elsewhere }));
  it("notices one also when that is all there is, or in more about the same search", () => {
    for (const text of ["can you buy from amazon?", "amazon?", "Amazon", "I prefer amazon"]) expect(read(text, true)).toEqual({ kind: "elsewhere", store: "Amazon" });
    expect(readText("from amazon", { asked: true, currency: "USD", query: "mug" })).toEqual({ kind: "elsewhere", store: "Amazon" });
    expect(readText("in blue from amazon", { asked: true, currency: "USD", query: "mug" })).toEqual({ kind: "refine", words: "in blue", place: "after", elsewhere: "Amazon" });
    expect(readText("under $15 on amazon", { asked: true, currency: "USD", query: "mug" })).toEqual({ kind: "price", prices: { maxPrice: 1_500 }, elsewhere: "Amazon" });
  });
  it("does not take a yes with a store in it for a yes", () => {
    for (const text of ["yes from amazon", "yes, on amazon", "buy it on amazon", "from amazon yes"]) expect(read(text, true).kind).not.toBe("yes");
  });
  it.each(["case for amazon kindle", "amazon echo stand", "target for archery", "stand for amazon", "a poster of target practice"])("does not take the thing in %j for a store", (text) => expect(read(text)).not.toHaveProperty("elsewhere"));
  it("says nothing about a store that the owner does not want", () => expect(read("a mug, not from amazon")).toEqual(search("mug")));

  it("does not take measures and counts for prices", () => {
    for (const text of ["desk under 30 inches", "27 inch monitor", "usb c cable 2 pack", "iphone 15 case", "bottle over 32 oz", "size 9 to 10 socks", "5 pound dumbbell"]) {
      expect(read(text)).toMatchObject({ kind: "search", search: { query: text } });
    }
  });

  it("needs something to look for", () => {
    for (const text of ["under $70", "$20", "find me", "...", "🙂", "something under $20", "cheaper under $20"]) expect(read(text)).toEqual({ kind: "empty" });
  });

  it("counts in the units of the currency", () => {
    expect(readText("mug under 3000 yen", { asked: false, currency: "JPY" })).toMatchObject({ kind: "search" });
    expect(readText("mug under ¥3000", { asked: false, currency: "JPY" })).toMatchObject({ kind: "search" });
    expect(readText("mug under 3000", { asked: false, currency: "JPY" })).toEqual(search("mug", { maxPrice: 3_000 }));
  });

  it("starts a search with any words when nothing was asked", () => {
    expect(read("no sugar chocolate")).toEqual(search("no sugar chocolate"));
  });
});

describe("the store", () => {
  it.each(["is this store legit?", "can I trust them?", "is it a scam", "never heard of them", "I don't trust that site", "is that a good store?", "are they a safe seller?", "is this fake?"])("is what %j is about", (text) => expect(isAboutTrust(text)).toBe(true));
  it.each(["do you have a good shop vac under $90?", "good company gifts?", "is there a safe place mat for kids?", "is this fake leather?", "are these fake plants?", "a trusted brand of headset?"])("is not what %j is about", (text) => expect(isAboutTrust(text)).toBe(false));
});

describe("a question about one certain item", () => {
  it.each(["is it loud?", "Is this wireless", "any reviews?", "what are the reviews like", "does it come in black?", "how big is it?", "when will it arrive?", "what are they made of", "tell me more about it"])("is seen in %j", (text) => expect(isAboutItem(text)).toBe(true));
  it.each(["quiet keyboard", "is there a wireless keyboard?", "what is a good gift for my dad?", "do you have mugs?", "is it possible to get a mug under $20", "does this come in blue instead", "how about a teapot"])("is not seen in %j", (text) => expect(isAboutItem(text)).toBe(false));
});
