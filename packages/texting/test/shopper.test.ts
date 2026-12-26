import { CatalogError, ServiceError } from "@browsernet/contracts";
import { describe, expect, it, vi } from "vitest";
import { isAboutTrust } from "../src/read.ts";
import { CLAUDE, OWNER, PAY, World, offer, open, order, product } from "./world.ts";

describe("shopping by text", () => {
  it("goes from a search over a no and a yes to an order, and follows it", async () => {
    const { world, text, heard, hears, purchases } = await open();
    const [first] = await text("wireless keyboard under $70");
    expect(world.searches).toEqual([{ query: "wireless keyboard", maxPrice: 7_000, limit: 10 }]);
    expect(first).toBe(
      ['"Keyboard one"', '$56.00 from "Keys & Co" (item $50.00, delivery $5.00, tax $1.00)', "To Sam Lee, 1 Example Way", 'The store says: "Final sale. See"', "The store's page:", "https://keys.example/one", "Buy it? Reply YES, NO or CHEAPER."].join("\n"),
    );
    expect(await text("NO")).toEqual([expect.stringContaining('"Keyboard two"\n$66.00')]);
    expect((await purchases()).filter(({ approval }) => approval !== null)).toEqual([]);

    await text("yes");
    await hears(/Pay \$66\.00/);
    expect(heard().at(-1)).toContain(`\n${PAY}\nOnly pay if the page shows $66.00.`);
    const bought = (await purchases()).find(({ approval }) => approval !== null);
    expect(bought).toMatchObject({ state: "handed_off", request: { sku: "two" }, approval: { total: 6_600, approvedBy: "owner" } });

    world.order = order();
    await hears(/^Ordered: "Keyboard two" from "Keys & Co" for \$66\.00, order #1042\. I will/);
    world.order = order({ shipment: { status: "shipped", carrier: "UPS", trackingUrl: "https://ups.example/1" } });
    await hears(/is on its way\. Carrier: "UPS"\. The store gave a link for tracking it\. You find that on your BrowserNet page\.$/);
    world.order = order({ status: "cancelled", cancelReason: "Out of stock", refunded: 0 });
    await hears(/cancelled your order #1042 for "Keyboard two"\. Its reason: "Out of stock"\. I see no refund yet/);
    // Everything is told exactly once, however often the store is asked.
    expect(heard().filter((line) => line.startsWith("Ordered"))).toHaveLength(1);
  });

  it("tells an estimate that goes back to an earlier day, but not every day of a countdown", async () => {
    const { world, text, heard, hears, purchases } = await open();
    await text("mechanical keyboard");
    await text("yes");
    await hears(/Pay \$/);
    const estimates = (): string[] => heard().filter((line) => line.startsWith("Delivery estimate"));
    for (const [index, day] of ["Jan 5", "Jan 9", "Jan 5"].entries()) {
      world.order = order({ total: 5_600, arrival: `Arrives ${day}` });
      await vi.waitFor(() => expect(estimates()).toHaveLength(index + 1), 10_000);
      expect(estimates().at(-1)).toContain(`"Arrives ${day}".`);
    }
    world.order = order({ total: 5_600, arrival: "Arrives tomorrow" });
    await vi.waitFor(async () => expect((await purchases())[0]?.order?.arrival).toBe("Arrives tomorrow"), 10_000);
    world.order = order({ total: 5_600, shipment: { status: "delivered" } });
    await hears(/ was delivered\./);
    expect(estimates()).toHaveLength(3);
  });

  it("looks for the same thing at a lower price when it is too dear", async () => {
    const { world, text, purchases } = await open();
    world.products = [product("one", 5_000), product("almost", 4_800), product("less", 3_000)];
    await text("coffee mug");
    expect(await text("cheaper please")).toEqual([expect.stringContaining('"Keyboard less"\n$36.00')]);
    expect(world.searches.at(-1)).toEqual({ query: "coffee mug", maxPrice: 4_000, limit: 10 });
    expect((await purchases()).map(({ request: { sku }, state }) => [sku, state])).toEqual(expect.arrayContaining([["one", "abandoned"], ["less", "awaiting_approval"]]));
    // More about it does not undo the wish for a lower price.
    expect(await text("in blue")).toEqual([expect.stringContaining('I found nothing for "coffee mug in blue"')]);
    expect(world.searches.at(-1)).toEqual({ query: "coffee mug in blue", maxPrice: 4_000, limit: 10 });
  });

  it("makes up for delivery when that took the item over the limit", async () => {
    const { world, text } = await open();
    world.products = [product("one", 2_400)];
    await text("mug under $25");
    await text("too expensive");
    // $30.00 with delivery is $5.00 over, which is more than the fifth that cheaper means otherwise.
    expect(world.searches.at(-1)).toEqual({ query: "mug", maxPrice: 1_900, limit: 10 });
  });

  it("shows the next one after a mistyped no, and does not look for the typo", async () => {
    const { world, text, purchases } = await open();
    await text("keyboard");
    const [first] = await purchases();
    await text("NPO");
    expect(world.searches).not.toContainEqual(expect.objectContaining({ query: expect.stringMatching(/npo/i) }));
    expect((await purchases()).find(({ id }) => id === first?.id)?.state).toBe("abandoned");
  });

  it("says why it trusts the store, with every price and to whoever asks", async () => {
    const world = new World();
    world.storeRecord = { site: "keys.example", since: "2013-05-01T00:00:00.000Z", ratings: { count: 1_082, value: 4.9 } };
    const { text } = await open(world);
    expect((await text("quiet keyboard")).at(-1)).toContain("\nThe store: web address since 2013, 4.9 of 5 from 1,082 ratings\n");
    for (const asked of ["Is this a trusted site?", "is it legit", "can I trust this store?", "is this a scam", "never heard of them", "I don't trust that site", "looks like a scam", "seems sketchy"]) {
      expect(await text(asked), asked).toEqual([expect.stringMatching(/has a web address that was registered in 2013, and what it sells has 4\.9 of 5 from 1,082 ratings\. That is a good sign, but no guarantee\./)]);
    }
    // Words like these can also be part of what somebody wants.
    expect(isAboutTrust("a trusted brand of keyboard")).toBe(false);
    // About the item, which only an agent can look into.
    expect(await text("is it reliable for gaming?")).toEqual([expect.stringContaining("I cannot answer questions about an item")]);
    expect(world.searches).toHaveLength(1);
  });

  it("does not vouch for a store that nobody has checked", async () => {
    const { text } = await open(new World());
    expect((await text("quiet keyboard")).at(-1)).not.toContain("The store:");
    expect(await text("is this a trusted site?")).toEqual([expect.stringContaining("I know nothing about")]);
  });

  it("keeps the shown item on offer when nothing cheaper is found", async () => {
    const { text, hears } = await open();
    await text("keyboard");
    expect(await text("cheaper")).toEqual([expect.stringContaining("I found nothing cheaper")]);
    expect(await text("when does it arrive?")).toEqual([expect.stringContaining("I cannot answer questions")]);
    await text("yes");
    await hears(/Pay \$56\.00 for "Keyboard one"/);
  });

  it("takes new limits and more words for the same search, and shows nothing twice", async () => {
    const { world, text } = await open();
    await text("keyboard under $70");
    expect(await text("under $62")).toEqual([expect.stringContaining('"Keyboard two"')]);
    expect(world.searches.at(-1)).toEqual({ query: "keyboard", maxPrice: 6_200, limit: 10 });
    world.products.push(product("four", 6_100));
    expect(await text("a quieter one")).toEqual([expect.stringContaining('"Keyboard four"')]);
    expect(world.searches.at(-1)).toEqual({ query: "quieter keyboard", maxPrice: 6_200, limit: 10 });
  });

  it("says when delivery takes it over the wanted price", async () => {
    const { text } = await open();
    await text("keyboard under $62");
    expect((await text("no"))[0]).toContain("With delivery and tax, that is over your $62.00.");
  });

  it("offers what stays within the limit with delivery, and passes over the rest", async () => {
    const { world, service, text, purchases, heard } = await open();
    world.products = [product("one", 1_995), product("two", 1_900), product("fits", 1_300), product("other", 1_200)];
    const offers = await text("mug under $20");
    expect(offers).toEqual([expect.stringMatching(/^"Keyboard fits"\n\$19\.00/)]);
    expect(offers[0]).not.toContain("over your");
    expect((await purchases()).map(({ request: { sku }, state }) => [sku, state])).toEqual([["fits", "awaiting_approval"], ["two", "abandoned"], ["one", "abandoned"]]);
    // The owner never heard of those, so they have not turned them down either.
    for (const { id } of (await purchases()).slice(1)) expect((await service.audit(OWNER, id)).events.at(-1)).toMatchObject({ type: "state.abandoned", actor: "agent" });
    expect(await text("no")).toEqual([expect.stringMatching(/^"Keyboard other"\n/)]);
    expect(heard().join("\n")).not.toMatch(/"Keyboard (?:one|two)"/);
  });

  it("offers the least of a few when none stays within the limit, and says so", async () => {
    const { world, text, purchases } = await open();
    world.products = [product("one", 1_995), product("two", 1_700), product("three", 1_900), product("four", 1_300)];
    const [offered] = await text("mug under $20");
    expect(offered).toMatch(/^"Keyboard two"\n\$23\.00/);
    expect(offered).toContain("With delivery and tax, that is over your $20.00, but it is the least of the 3 that I priced.");
    expect((await purchases()).filter(({ state }) => state === "awaiting_approval")).toHaveLength(1);
    // Each store was asked once.
    expect(await purchases()).toHaveLength(3);
    // After a no, it looks further.
    expect(await text("no")).toEqual([expect.stringMatching(/^"Keyboard four"\n\$19\.00/)]);
  });

  it("offers the only one that there is, without asking its store twice", async () => {
    const { world, text, purchases } = await open();
    world.products = [product("one", 1_995)];
    expect((await text("mug under $20"))[0]).toContain("With delivery and tax, that is over your $20.00.\n");
    expect(await purchases()).toHaveLength(1);
    expect(await text("no")).toEqual([expect.stringContaining('nothing more for "mug"')]);
  });

  it("goes back to what was over the limit when the others have no price", async () => {
    const { world, text } = await open();
    world.products = [product("one", 1_995), product("bad", 1_900)];
    world.failures.set("bad", { code: "OUT_OF_STOCK", message: "Gone." });
    expect(await text("mug under $20")).toEqual([expect.stringMatching(/^"Keyboard one"\n\$25\.95/)]);
  });

  it("asks about the least of what it has when no more prices can be had", async () => {
    const { world, service, text } = await open();
    world.products = [product("one", 1_500), product("two", 1_900), product("three", 1_300)];
    const request = service.requestPurchase.bind(service);
    let asked = 0;
    service.requestPurchase = (...input) => ((asked += 1) > 2 ? Promise.reject(new ServiceError("TOO_MANY_REQUESTS", "Too many.")) : request(...input));
    const [offered] = await text("mug under $20");
    expect(offered).toMatch(/^"Keyboard one"\n[^]*over your \$20\.00, but it is the least of the 2 that I priced\./);
  });

  it.each([
    ["answers with an error", () => Promise.reject(new CatalogError("UNAVAILABLE", "Shop's catalog did not answer."))],
    ["does not answer", () => Promise.reject(new DOMException("Too late", "TimeoutError"))],
  ])("asks about the least of what it has when the catalog %s", async (_name, fail) => {
    const world = new World();
    world.products = [product("one", 1_500), product("two", 1_900)];
    let pages = 0;
    const { text } = await open(world, { catalog: { ...world.catalog, search: async (input, signal) => ((pages += 1) > 1 ? fail() : { ...(await world.catalog.search(input, signal)), nextCursor: "more" }) } });
    expect(await text("mug under $20")).toEqual([expect.stringMatching(/^"Keyboard one"\n[^]*the least of the 2/)]);
    world.failures.set("two", { code: "OUT_OF_STOCK", message: "Gone." });
    pages = 0;
    expect(await text("cup under $20")).toEqual([expect.stringMatching(/^"Keyboard one"\n[^]*over your \$20\.00\.\n/)]);
  });

  it("says so when the catalog does not answer in time", async () => {
    const world = new World();
    const { text } = await open(world, { catalog: { ...world.catalog, search: () => Promise.reject(new DOMException("Too late", "TimeoutError")) } });
    expect(await text("mug")).toEqual([expect.stringContaining("did not answer in time")]);
  });

  it("goes on after a restart while it looks further, and still knows the least", async () => {
    const world = new World();
    world.products = [product("one", 1_500), product("two", 1_900)];
    let pages = 0;
    const { text, restart, hears, purchases } = await open(world, {
      catalog: {
        ...world.catalog,
        search: async (input, signal) => {
          if ((pages += 1) === 2) await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
          return { ...(await world.catalog.search(input, signal)), nextCursor: pages === 1 ? "more" : null };
        },
      },
    });
    void text("mug under $20");
    await vi.waitFor(() => expect(pages).toBe(2), 10_000);
    await restart();
    await hears(/^"Keyboard one"\n[^]*over your \$20\.00, but it is the least of the 2/);
    expect((await purchases()).filter(({ state }) => state === "awaiting_approval")).toHaveLength(1);
  });

  it("does not bring back what was turned down when the limit changes at once", async () => {
    const world = new World();
    world.products = [product("one", 1_300), product("two", 1_200), product("three", 1_100)];
    const { text, receive, hears } = await open(world);
    await text("mug under $20");
    let release = (): void => undefined;
    world.gate = new Promise((resolve) => (release = resolve));
    await receive("no");
    await receive("under $19");
    release();
    await hears(/^"Keyboard two"\n/);
  });

  it("prices and offers a product once, however often the catalog names it", async () => {
    const world = new World();
    world.products = [product("one", 1_500), product("two", 1_900)];
    let pages = 0;
    const { text, purchases } = await open(world, { catalog: { ...world.catalog, search: async (input, signal) => ({ ...(await world.catalog.search(input, signal)), nextCursor: (pages += 1) < 5 ? "more" : null }) } });
    expect(await text("mug under $20")).toEqual([expect.stringMatching(/^"Keyboard one"\n[^]*the least of the 2/)]);
    expect(await text("no")).toEqual([expect.stringContaining("nothing more for")]);
    expect(await purchases()).toHaveLength(2);
  });

  it("answers an owner who asks how it is going", async () => {
    const world = new World();
    const { text, receive, hears, quiet, heard } = await open(world);
    let release = (): void => undefined;
    world.gate = new Promise((resolve) => (release = resolve));
    void text("mug");
    await vi.waitFor(async () => expect(world.searches).toHaveLength(1));
    await receive("any luck?");
    await receive("hello?");
    release();
    await hears(/^"Keyboard one"\n/);
    await quiet();
    expect(heard().slice(0, 2)).toEqual(["I am still getting a price. Text DONE to stop.", "I am still getting a price. Text DONE to stop."]);
    expect(world.searches).toHaveLength(1);
  });

  it("asks about the kind that the owner picked, whatever it costs", async () => {
    const { world, text } = await open();
    const [small, large] = [[{ name: "Size", label: "S" }], [{ name: "Size", label: "L" }]];
    world.products = [product("mug", 1_300, { choices: [{ name: "Size", values: [{ label: "S", available: true }, { label: "L", available: true }] }], offers: [offer("s", 1_300, { options: small }), offer("l", 1_900, { options: large })] }), product("other", 1_200)];
    await text("mug under $20");
    await text("options");
    expect((await text("L"))[0]).toMatch(/^"Keyboard l"\n[^]*over your \$20\.00/);
  });

  it("says that it cannot buy from another store, and looks where it can", async () => {
    const { world, text } = await open();
    const NOT_THERE = "I cannot buy from Amazon, only from the stores that I know";
    expect(await text("One last thing, can you find me a mug for less than 70. Preferably amazon")).toEqual([`${NOT_THERE}, so I am looking there.`, expect.stringMatching(/^"Keyboard one"\n/)]);
    expect(world.searches).toEqual([{ query: "mug", maxPrice: 7_000, limit: 10 }]);
    expect(await text("can you buy it from amazon?")).toEqual([expect.stringMatching(`^${NOT_THERE}\\.`)]);
    expect(await text("yes on amazon")).toEqual([expect.stringContaining("YES")]);
    expect(world.searches).toHaveLength(1);
  });

  it("ends when nothing is left, and says when there was nothing", async () => {
    const { world, text, purchases } = await open();
    world.products = [product("one", 5_000)];
    await text("keyboard");
    expect(await text("no")).toEqual([expect.stringContaining('nothing more for "keyboard"')]);
    expect(await text("yes")).toEqual([expect.stringContaining("nothing to answer")]);
    world.products = [];
    expect(await text("blue keyboard")).toEqual([expect.stringContaining("I found nothing")]);
    expect((await purchases()).every(({ state }) => state === "abandoned")).toBe(true);
  });

  it("passes over items without a price, but not without end", async () => {
    const { world, text } = await open();
    world.failures.set("one", { code: "OUT_OF_STOCK", message: "Gone." });
    expect(await text("keyboard")).toEqual([expect.stringContaining('"Keyboard two"')]);
    await text("done");
    world.products = Array.from({ length: 9 }, (_, i) => product(`bad-${i}`, 5_000));
    for (const { id } of world.products) world.failures.set(id, { code: "MERCHANT_ERROR", message: "No." });
    const before = world.searches.length;
    expect(await text("keyboard")).toEqual([expect.stringContaining("could not get a final price")]);
    expect(world.searches.length).toBe(before + 1);
  });

  it("stops at once when the owner's account is the problem", async () => {
    const { world, text, purchases } = await open();
    for (const id of ["one", "two", "three"]) world.failures.set(id, { code: "ACCOUNT_NOT_READY", message: "Connect your Shop account in the BrowserNet console." });
    expect(await text("keyboard")).toEqual(["Connect your Shop account in the BrowserNet console."]);
    expect(await purchases()).toHaveLength(1);
  });

  it("answers a catalog that does not", async () => {
    const world = new World();
    const { text } = await open(world, { catalog: { ...world.catalog, search: () => Promise.reject(new CatalogError("UNAVAILABLE", "Shop's catalog did not answer. Try again in a moment.")) } });
    expect(await text("keyboard")).toEqual(["Shop's catalog did not answer. Try again in a moment."]);
  });

  it("shows other sizes and colors, and offers the one that is asked for", async () => {
    const { world, text, purchases } = await open();
    const variant = (sku: string, color: string, size: string, available = true) => offer(sku, 5_000, { available, options: [{ name: "Color", label: color }, { name: "Size", label: size }] });
    world.products = [
      product("shoe", 5_000, {
        choices: [
          { name: "Color", values: [{ label: "Black", available: true }, { label: "Red", available: true }] },
          { name: "Size", values: [{ label: "10", available: true }, { label: "11", available: false }] },
        ],
        offers: [variant("b10", "Black", "10"), variant("r10", "Red", "10"), variant("b11", "Black", "11", false)],
      }),
    ];
    const [question] = await text("shoes");
    expect(question).toContain('\nOptions: "Color: Black, Size: 10"\n');
    expect(question).toContain("Reply OPTIONS");
    expect(await text("options")).toEqual(['The store offers:\n"Color: Black, Red"\n"Size: 10, 11 (sold out)"\nReply with what you want, such as: "Black"']);
    expect(await text("size 11")).toEqual([expect.stringContaining('"Color Black, Size 11" is not available')]);
    expect((await text('"red"'))[0]).toContain("Color: Red, Size: 10");
    await text("yes");
    expect((await purchases()).filter(({ approval }) => approval !== null).map(({ request }) => request.sku)).toEqual(["r10"]);
  });

  it("says so when the store changed the price after the yes, and gives no link", async () => {
    const { world, text, heard, hears } = await open();
    await text("keyboard");
    world.liveTotalOff = 900;
    await text("yes");
    await hears(/^Nothing was bought\. "Keyboard one"/);
    expect(heard().join()).not.toContain(PAY);
  });
});

describe("what a yes covers", () => {
  it("is never more than the one offer in the last question", async () => {
    const { text, purchases } = await open();
    await text("keyboard");
    expect(await text("yes but only if it is quiet")).toEqual([expect.stringContaining("only understand plain answers")]);
    expect(await text("ok")).toEqual([expect.stringContaining("only understand plain answers")]);
    expect((await purchases()).filter(({ approval }) => approval !== null)).toEqual([]);
    await text("yes");
    await text("yes");
    expect((await purchases()).filter(({ approval }) => approval !== null)).toHaveLength(1);
  });

  it("does not pass from one question to the next when it is sent twice", async () => {
    const { text, claudeAsks, purchases, heard, hears } = await open();
    const waiting = await claudeAsks("cable");
    await hears(/^Claude wants to buy this for you:\n"Keyboard cable"/);
    await text("keyboard");
    await text("yes");
    // The search is over, so the agent's request comes back at once, and the second tap lands on it.
    expect(heard().filter((line) => line.startsWith("Claude wants"))).toHaveLength(2);
    expect(await text("yes", { hurried: true })).toEqual([expect.stringContaining('reply YES again to buy "Keyboard cable" for $46.00')]);
    expect((await purchases()).find(({ id }) => id === waiting.id)?.approval).toBeNull();
    await text("yes", { hurried: true });
    expect((await purchases()).find(({ id }) => id === waiting.id)?.approval).not.toBeNull();
  });

  it("is taken at once for a search that followed no open offer, and asked for again when one was open", async () => {
    const { text, purchases } = await open();
    await text("keyboard");
    await text("yes");
    await text("quiet keyboard", { hurried: true });
    await text("yes", { hurried: true });
    expect((await purchases()).filter(({ approval }) => approval !== null)).toHaveLength(2);
    await text("mug");
    await text("other mug", { hurried: true });
    expect(await text("yes", { hurried: true })).toEqual([expect.stringContaining("reply YES again")]);
  });

  it("is not kept for an offer that comes later", async () => {
    const { world, receive, quiet, purchases, heard } = await open();
    let release = (): void => undefined;
    world.gate = new Promise((resolve) => (release = resolve));
    await receive("keyboard");
    await receive("yes");
    await vi.waitFor(() => expect(heard().at(-1)).toContain("still getting a price"));
    release();
    await quiet();
    expect((await purchases()).map(({ state }) => state)).toEqual(["awaiting_approval"]);
  });

  it("ends with the offer", async () => {
    const world = new World();
    world.quoteMs = 1_500;
    const { text, hears, purchases } = await open(world);
    await text("keyboard");
    await hears(/Time ran out/);
    expect(await text("yes")).toEqual([expect.stringContaining("nothing to answer")]);
    expect((await purchases()).map(({ state }) => state)).toEqual(["failed"]);
  });

  it("cannot come from an agent", async () => {
    const { service, claudeAsks } = await open();
    const { id, quoteHash } = await claudeAsks("cable");
    await expect(service.approve(CLAUDE, id, quoteHash ?? "")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(() => service.onChange(CLAUDE, () => undefined)).toThrow();
  });
});

describe("agents that ask", () => {
  it("asks about them one at a time, and turns down only the one that got the no", async () => {
    const { claudeAsks, hears, heard, text, service } = await open();
    const [first, second] = [await claudeAsks("cable"), await claudeAsks("stand")];
    await hears(/"Keyboard cable"/);
    expect(heard().join()).not.toContain('"Keyboard stand"');
    expect(await text("no")).toEqual(["OK, I turned it down.", expect.stringContaining('"Keyboard stand"')]);
    expect((await service.getPurchase(OWNER, first.id)).state).toBe("abandoned");
    expect((await service.getPurchase(OWNER, second.id)).state).toBe("awaiting_approval");
  });

  it("sends the owner to the agent for anything but a yes or a no", async () => {
    const { world, text, claudeAsks, quiet, heard } = await open();
    await claudeAsks("one");
    await vi.waitFor(() => expect(heard()).toHaveLength(1));
    await quiet();
    for (const wish of ["cheaper please", "in blue", "under $20"]) expect(await text(wish)).toEqual([expect.stringMatching(/^Claude asked for this one, so tell Claude what you want instead\./)]);
    expect(world.searches).toEqual([]);
    expect(await text("no")).toEqual([expect.stringContaining("turned it down")]);
  });

  it("notices a decision that was made in the console", async () => {
    const { claudeAsks, hears, service, text, heard } = await open();
    const asked = await claudeAsks("cable");
    await hears(/"Keyboard cable"/);
    await service.decline(OWNER, asked.id);
    expect(await text("yes")).toEqual([expect.stringContaining("nothing to answer")]);
    const other = await claudeAsks("stand");
    await service.approve(OWNER, other.id, other.quoteHash ?? "");
    await hears(/^Pay \$46\.00 for "Keyboard stand"/);
    expect(heard().join()).not.toContain("Nothing was bought");
  });

  it.each(["withdrawn", "over"])("does not let a yes to something that is %s approve the next one, however much later that comes", async (how) => {
    const world = new World();
    if (how === "over") world.quoteMs = 1_000;
    const { claudeAsks, hears, service, text } = await open(world);
    const first = await claudeAsks("cable");
    await hears(/^Claude wants to buy this for you:\n"Keyboard cable"/);
    world.now += 10_000;
    if (how === "withdrawn") await service.cancel(CLAUDE, first.id);
    await hears(how === "withdrawn" ? /^Claude withdrew "Keyboard cable", so there is nothing left to answer about it\.$/ : /^Time ran out on that offer/);
    world.quoteMs = 3_600_000;
    world.now += 3_600_000;
    const next = await claudeAsks("stand");
    await hears(/^Claude wants to buy this for you:\n"Keyboard stand"/);
    world.now += 2_000;
    expect(await text("yes", { hurried: true })).toEqual(['That came right after my last text, so to be sure: reply YES again to buy "Keyboard stand" for $46.00.']);
    expect((await service.getPurchase(OWNER, next.id)).state).toBe("awaiting_approval");
    await text("yes");
    await hears(/^Pay \$46\.00 for "Keyboard stand"/);
  });

  it("only takes a yes from the console for a question that the page showed", async () => {
    const { world, claudeAsks, hears, quiet, service, shopper, conversation, heard } = await open();
    await claudeAsks("cable");
    await hears(/"Keyboard cable"/);
    await quiet();
    const seen = conversation().messages.at(-1)?.id ?? null;
    const [first] = await service.listPurchases(OWNER);
    await service.decline(OWNER, first?.id ?? "");
    const next = await claudeAsks("stand");
    await hears(/"Keyboard stand"/);
    world.now += 60_000;
    for (const shown of [seen, null, "a message that is long gone"]) {
      const before = heard().length;
      await shopper().receive({ text: "yes", seen: shown });
      await vi.waitFor(() => expect(heard().slice(before)).toEqual(['Our texts crossed. "Keyboard stand" for $46.00 is still waiting for your YES or NO.']));
      world.now += 60_000;
    }
    expect((await service.getPurchase(OWNER, next.id)).state).toBe("awaiting_approval");
  });
});

describe("the conversation", () => {
  it("carries on after a restart and tells what happened meanwhile, once", async () => {
    const { world, text, restart, close, hears, heard, purchases } = await open();
    await text("keyboard");
    await restart();
    await text("yes");
    await hears(/^Pay \$56/);
    await close();
    world.order = order({ total: 5_600 });
    await vi.waitFor(async () => expect((await purchases())[0]?.state).toBe("confirmed"), 10_000);
    await restart();
    await hears(/^Ordered: "Keyboard one"/);
    await restart();
    await text("help");
    expect(heard().filter((line) => line.startsWith("Ordered"))).toHaveLength(1);
  });

  it("does not repeat old purchases to somebody who is new here", async () => {
    const { world, claudeAsks, service, close, restart, quiet, heard, purchases } = await open();
    await close();
    const old = await claudeAsks("cable");
    await service.approve(OWNER, old.id, old.quoteHash ?? "");
    await vi.waitFor(async () => expect((await purchases())[0]?.state).toBe("handed_off"), 10_000);
    world.memory = null;
    await restart();
    await quiet();
    expect(heard()).toEqual([]);
    world.order = order({ total: 4_600 });
    await vi.waitFor(() => expect(heard()).toEqual([expect.stringMatching(/^Ordered: "Keyboard cable"/)]), 10_000);
  });

  it("goes quiet after STOP, and catches up after START", async () => {
    const { world, text, claudeAsks, service, heard, hears } = await open();
    expect(await text("stop")).toEqual([expect.stringContaining("START")]);
    const asked = await claudeAsks("cable");
    await service.approve(OWNER, asked.id, asked.quoteHash ?? "");
    await service.waitForChange(OWNER, asked.id, ["awaiting_approval", "approved", "paying"], 10_000);
    expect(await text("keyboard")).toEqual([expect.stringContaining("Text START")]);
    expect(world.searches).toEqual([]);
    expect(heard().join()).not.toContain('"Keyboard cable"');
    await text("START");
    await hears(/^Pay \$46\.00 for "Keyboard cable"/);
  });

  it("lets go of the open offer when a new search starts or the owner is done", async () => {
    const { text, purchases } = await open();
    await text("keyboard");
    await text("quiet keyboard");
    expect((await purchases()).map(({ state }) => state).toSorted()).toEqual(["abandoned", "awaiting_approval"]);
    expect(await text("done")).toEqual(['OK, I turned down "Keyboard one". Text me whenever you want something.']);
    expect((await purchases()).every(({ state }) => state === "abandoned")).toBe(true);
  });

  it("does not keep a card number", async () => {
    const { world, text, conversation } = await open();
    expect(await text("use 4242 4242 4242 4242 for it")).toEqual([expect.stringContaining("never text a card number")]);
    expect(JSON.stringify([world.memory, conversation()])).not.toMatch(/4242/);
    expect(world.searches).toEqual([]);
  });
});
