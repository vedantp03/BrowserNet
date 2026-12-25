import { describe, expect, it } from "vitest";
import { isAboutItem, isAboutTrust, isImpatient, readPlainWord, readText, type Reading, refined } from "../src/read.ts";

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
