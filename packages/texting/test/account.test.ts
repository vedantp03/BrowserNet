import { CatalogError, type Purchase } from "@browsernet/contracts";
import { describe, expect, it, vi } from "vitest";
import { HelperError, type TextHelper } from "../src/index.ts";
import { isClearlySearch, readAboutShop } from "../src/read.ts";
import { accountContext } from "../src/wording.ts";
import { FakeAccount, MERCHANT, open, order, product, World } from "./world.ts";

const FOUND = 'I found "Keyboard one", $50.00 before delivery and taxes.';
const PICKED = FOUND.replace("I found", "Claude picked");
const NEEDED = "I need your Shop account to know where to deliver and what it costs in full. Connect it here:";
const LINK = (n: number, why = `${FOUND} ${NEEDED}`, hasItem = true): string =>
  [why, `https://accounts.shop.app/device?user_code=CODE-${n}`, `Only allow it if Shop shows the code CODE-${n}.`, `${hasItem ? "I then go on with your item by myself. " : ""}The link works for 15 minutes. Text LINK for a new one${hasItem ? ", or NO to drop the item" : ""}.`].join("\n");
const CONNECTED = "Shop is connected. It ends the connection in 60 minutes, and I ask again when I need it. I am getting the full price now.";

async function openWithShop(options: Parameters<typeof open>[1] = {}) {
  const world = new World();
  const account = new FakeAccount(() => world.now);
  world.account = account;
  return { ...(await open(world, options)), account };
}

/** Each turn of the owner's agent does what the test says. */
async function openWithHelper() {
  const heard: string[] = [];
  const turns: (() => Promise<string>)[] = [];
  const helper: TextHelper = { name: "Claude", agentId: "agent-helper", answer: async (text) => (heard.push(text), (await turns.shift()?.()) ?? "Nothing to say.") };
  const talk = await openWithShop({ helper: () => helper });
  let requests = 0;
  /** As the agent does it: it asks for the price and waits for the answer. */
  async function picks(sku: string): Promise<Purchase> {
    const { id } = await talk.service.requestPurchase({ kind: "agent", id: helper.agentId }, { merchantId: MERCHANT.id, sku, quantity: 1, maxTotal: 50_000, reason: "It fits" }, `helper-${(requests += 1)}`);
    return talk.service.waitForChange({ kind: "agent", id: helper.agentId }, id, ["draft", "quoted"], 10_000);
  }
  return { ...talk, helperHeard: heard, turns, picks };
}

describe("connecting Shop by text", () => {
  it("texts a link that works on the phone, and goes on with the same item once it is used", async () => {
    const { world, account, text, heard, hears, purchases } = await openWithShop();
    expect(await text("keyboard under $70")).toEqual([LINK(1)]);
    expect(account.asked).toEqual([{ onAnyDevice: true, isNew: false }]);
    await account.approve();
    await hears(/^"Keyboard one"\n\$56\.00/);
    expect(heard().slice(-2)[0]).toBe(CONNECTED);
    expect(world.searches).toHaveLength(1);
    // It is still the owner's own search, so everything that they can say about it works.
    expect(await text("no")).toEqual([expect.stringContaining('"Keyboard two"')]);
    await text("yes");
    await hears(/Pay \$66\.00/);
    expect((await purchases()).map(({ request: { sku }, state }) => [sku, state])).toEqual([["two", "handed_off"], ["one", "abandoned"]]);
  });

  it("says where it can buy when the owner names another store", async () => {
    const { text } = await openWithShop();
    expect(await text("keyboard under $70, preferably amazon")).toEqual(["I cannot buy from Amazon, only from stores that sell through Shop, so I am looking there.", LINK(1)]);
  });

  it("asks about the item that waited, also when delivery takes it over the limit", async () => {
    const { account, text, hears } = await openWithShop();
    await text("keyboard under $52");
    await account.approve();
    await hears(/^"Keyboard one"\n\$56\.00[^]*With delivery and tax, that is over your \$52\.00\./);
  });

  it("goes on with one item when Shop ends the connection while it looks for one within the limit", async () => {
    const { world, account, text, hears, purchases } = await openWithShop();
    await account.approve();
    world.products = [product("one", 5_000), product("two", 5_100)];
    const quote = world.route.quote.bind(world.route);
    let priced = 0;
    world.route.quote = (...input) => {
      if ((priced += 1) === 2) account.state = "expired";
      return quote(...input);
    };
    const open = async (): Promise<string[]> => (await purchases()).filter(({ state }) => ["draft", "on_hold", "quoted", "awaiting_approval"].includes(state)).map(({ request: { sku } }) => sku);
    expect((await text("keyboard under $52")).at(-1)).toMatch(/^I found "Keyboard two", /);
    expect(await open()).toEqual(["two"]);
    await account.approve();
    await hears(/^"Keyboard two"\n[^]*over your \$52\.00\.\n/);
    expect(await open()).toEqual(["two"]);
  });

  it("says so when the item gets no price after all, before it shows another one", async () => {
    const { world, account, text, heard, hears } = await openWithShop();
    await text("keyboard under $70");
    world.failures.set("one", { code: "MERCHANT_ERROR", message: "The store does not accept this order as it is." });
    await account.approve();
    await hears(/^"Keyboard two"\n\$66\.00/);
    expect(heard().slice(-3)).toEqual([CONNECTED, 'I could not get a full price for "Keyboard one". The store does not accept this order as it is. I am looking for another one.', expect.stringContaining('"Keyboard two"')]);
  });

  it("does the same for what the owner's agent picked, after the agent has had its say", async () => {
    const { account, text, helperHeard, turns, picks, hears, purchases } = await openWithHelper();
    turns.push(async () => (expect((await picks("one")).state).toBe("on_hold"), 'I picked "Keyboard one". I need your Shop account for the price.'));
    expect(await text("something quiet")).toEqual(['Claude: I picked "Keyboard one". I need your Shop account for the price.', LINK(1, `${PICKED} ${NEEDED}`)]);
    await account.approve();
    await hears(/^"Keyboard one"\n\$56\.00 [^]*YES or NO, or say what you want instead/);
    // The agent is not needed for that.
    expect(helperHeard).toHaveLength(1);
    await text("yes");
    await hears(/Pay \$56\.00/);
    expect((await purchases()).map(({ agentId, state }) => [agentId, state])).toEqual([["agent-helper", "handed_off"]]);
  });

  it.each([["instead of", ["two"]], ["as well as", ["one", "two"]]])("lets the agent take something else %s an item that waits", async (how, bought) => {
    const { account, service, text, heard, helperHeard, turns, picks, hears, quiet, purchases } = await openWithHelper();
    let first = "";
    turns.push(async () => ((first = (await picks("one")).id), "One."), async () => {
      if (how === "instead of") await service.cancel({ kind: "agent", id: "agent-helper" }, first);
      return (await picks("two"), "Two then.");
    });
    await text("a keyboard");
    expect(await text(`two ${how} one`)).toEqual(["Claude: Two then.", `Claude picked "Keyboard two", $60.00 before delivery and taxes. My last link for Shop works for that too. Text LINK for a new one, or NO to drop ${bought.length > 1 ? '"Keyboard two"' : "the item"}.`]);
    expect(account.links).toBe(1);
    expect(helperHeard[1]?.split("\n")).toEqual([
      "[BrowserNet: the owner's Shop account is not connected. They were texted a link to Shop's own page, with a code that Shop shows there too. It works for 15 more minutes, and they get a new one when they text LINK.]",
      expect.stringMatching(new RegExp(`^\\[BrowserNet: your purchase ${first} is on hold .*do not request it again\\. .*INSTEAD, call cancel_purchase .*AS WELL, leave it alone\\.\\]$`)),
      `The owner texts: two ${how} one`,
    ]);
    await account.approve();
    // Whichever store answers first comes first. The news about one purchase puts the question about the other last again.
    for (let i = 1; i <= bought.length; i += 1) {
      await vi.waitFor(() => expect(heard().at(-1)).toMatch(/YES or NO/));
      await quiet();
      await text("yes");
      await vi.waitFor(() => expect(heard().filter((line) => line.startsWith("Pay "))).toHaveLength(i));
    }
    for (const sku of bought) await hears(new RegExp(`^Pay .* for "Keyboard ${sku}" `));
    expect((await purchases()).filter(({ state }) => state === "handed_off").map(({ request }) => request.sku).toSorted()).toEqual(bought.toSorted());
  });

  it.each(["done", "Done!", "yes", "I connected it", "ok done"])("takes %j for having connected it, before and after it noticed", async (words) => {
    const { account, text, hears, receive, purchases, heard } = await openWithShop();
    await text("keyboard");
    // Shop is only asked every few seconds, so the text can come first.
    const answer = text(words);
    setTimeout(() => void account.approve(), 20);
    expect((await answer)[0]).toBe(CONNECTED);
    await hears(/^"Keyboard one"\n/);
    expect(account.links).toBe(1);
    expect((await purchases()).map(({ state }) => state)).toEqual(["awaiting_approval"]);
    if (words === "yes") return;
    // The item must not be thrown away by the same word, which ends everything at other times.
    await receive(words);
    await hears(/^"Keyboard one" for \$56\.00 is still waiting for your YES or NO\.$/);
    expect(heard().filter((line) => line.startsWith("Shop is connected"))).toHaveLength(1);
    expect((await purchases())[0]?.state).toBe("awaiting_approval");
  });

  it("does not take a yes that was about Shop for a yes to the item", async () => {
    const { world, account, text, receive, quiet, heard, purchases } = await openWithShop();
    let price: () => void = () => undefined;
    await text("keyboard");
    world.gate = new Promise((resolve) => (price = resolve));
    await account.approve();
    await vi.waitFor(() => expect(heard().at(-1)).toBe(CONNECTED));
    await receive("yes");
    await vi.waitFor(() => expect(heard().at(-1)).toBe("Shop is connected, and I am getting the full price. Give me a moment."));
    price();
    await vi.waitFor(() => expect(heard().at(-1)).toContain("Buy it?"));
    await receive("yes");
    await quiet();
    expect(heard().at(-1)).toMatch(/reply YES again to buy "Keyboard one"/);
    expect((await purchases()).every(({ approval }) => approval === null)).toBe(true);
  });

  it("says so when it is not connected yet, gives a new link when asked, and drops the item on a no", async () => {
    const { account, text, purchases, conversation, heard } = await openWithShop();
    await text("keyboard");
    expect(conversation().working).toBe(false);
    // The same one, because the owner may be in the middle of it.
    expect(await text("done")).toEqual([LINK(1, "Shop is not connected yet. Do it here:")]);
    expect(await text("LINK")).toEqual([LINK(2, "Connect your Shop account here:")]);
    expect(await text("cheaper")).toEqual([expect.stringContaining("I need your Shop account for that.")]);
    expect(await text("never mind")).toEqual(['OK, I dropped "Keyboard one". Text me whenever you want something.']);
    await account.approve();
    await vi.waitFor(() => expect(heard().at(-1)).toBe("Shop is connected. It ends the connection in 60 minutes, and I ask again when I need it. Text me what you want."));
    expect(await purchases()).toHaveLength(1);
  });

  it("goes on when Shop is connected in the console, and says nothing when nobody waits for it", async () => {
    const { account, text, hears, heard, quiet } = await openWithShop();
    account.lastsMs = null;
    await account.approve();
    await quiet();
    expect(heard()).toEqual([]);
    await account.disconnect();
    await text("keyboard");
    await account.approve();
    await hears(/^Shop is connected\. I am getting the full price now\.$/);
    await hears(/^"Keyboard one"\n/);
  });

  it("goes on at a DONE when the news that Shop is connected got lost, and always answers one", async () => {
    const { account, text, hears } = await openWithShop();
    await text("keyboard under $70");
    account.state = "connected";
    account.connectedAt = new Date().toISOString();
    expect((await text("done"))[0]).toBe(CONNECTED);
    await hears(/^"Keyboard one"\n\$56\.00/);
  });

  it("asks for what else is missing in the account, and tries again when told", async () => {
    const { world, account, text, purchases } = await openWithShop();
    await account.approve();
    world.failures.set("one", { code: "ACCOUNT_NOT_READY", message: "Your Shop account has no delivery address. Add one in Shop." });
    const missing = "Your Shop account has no delivery address. Add one in Shop. Text DONE when I should try again, or NO to drop the item.";
    expect(await text("keyboard")).toEqual([`${FOUND} ${missing}`]);
    // Shop is connected, so nothing goes on by itself, whatever the owner says.
    const waits = '"Keyboard one" ($50.00 before delivery and taxes) is waiting for your Shop account. Your Shop account has no delivery address. Add one in Shop. Text DONE when I should try again, or NO to drop the item.';
    for (const words of ["ok", "in a minute", "how do I add an address?", "why?", "it doesn't work"]) expect(await text(words)).toEqual([waits]);
    expect(await text("done")).toEqual([expect.stringContaining("getting the full price"), missing]);
    world.failures.clear();
    expect(await text("I added it")).toEqual([expect.stringContaining("getting the full price"), expect.stringContaining('"Keyboard one"\n$56.00')]);
    expect(account.links).toBe(0);
    expect(await purchases()).toHaveLength(1);
  });

  it("sends a new link after a restart, because the old one is dead", async () => {
    const { world, account, text, restart, hears, heard, quiet } = await openWithShop();
    await text("keyboard");
    account.state = "disconnected";
    await restart();
    await quiet();
    expect(heard().at(-1)).toBe(LINK(2, "I was restarted, so my last link does not work any more. Connect Shop here:"));
    // One that had run out anyway is no reason to text somebody.
    account.state = "disconnected";
    world.now += 16 * 60_000;
    const before = heard().length;
    await restart();
    await quiet();
    expect(heard()).toHaveLength(before);
    await account.approve();
    await hears(/^"Keyboard one"\n/);
  });

  it("goes on after a restart when Shop was connected in between", async () => {
    const { account, text, restart, hears, purchases } = await openWithShop();
    await text("keyboard");
    account.state = "connected";
    account.connectedAt = new Date().toISOString();
    await restart();
    await hears(/^"Keyboard one"\n/);
    expect(await purchases()).toHaveLength(1);
  });

  it("says when Shop gives no link, and gets one later", async () => {
    const { account, text } = await openWithShop();
    account.isDown = true;
    expect(await text("keyboard")).toEqual([`${FOUND} I could not get a link from Shop just now. Text LINK to try again.`]);
    account.isDown = false;
    expect(await text("link")).toEqual([LINK(1, "Connect your Shop account here:")]);
  });

  it("says that it cannot follow an order any more when Shop ends the connection", async () => {
    const { world, account, text, hears, heard, quiet } = await openWithShop();
    await account.approve();
    await account.end();
    await quiet();
    expect(heard()).toEqual([]);
    await account.approve();
    await text("keyboard");
    await text("yes");
    world.order = order();
    await hears(/^Ordered/);
    await account.end();
    await hears(/^Shop has ended our connection, so I cannot see news about your orders/);
    expect(await text("link")).toEqual([LINK(1, "Connect your Shop account here:", false)]);
  });

  describe("with a page of BrowserNet's own, where a connection lasts", () => {
    const page = "https://browsernet.example/connections/shop";
    const PAGE = (why: string, hasItem = true): string => `${why}\n${page}\nIt stays connected from then on${hasItem ? ", and I go on with your item by myself" : ""}. Text LINK to get this link again${hasItem ? ", or NO to drop the item" : ""}.`;

    it("texts that page instead of one of Shop's, and goes on with the same item once Shop is connected there", async () => {
      const { world, account, text, heard, hears } = await openWithShop({ connectPageUrl: page });
      expect(await text("keyboard")).toEqual([PAGE(`${FOUND} ${NEEDED}`)]);
      expect(await text("link")).toEqual([PAGE("Connect your Shop account here:")]);
      // A page has no code to compare, whatever the owner means by it.
      for (const said of ["what is the code", "it shows another code", "done"]) expect(await text(said), said).toEqual([PAGE("Shop is not connected yet. Do it here:")]);
      // Shop was never asked for a link that ends.
      expect(account.asked).toEqual([]);
      account.lastsMs = null;
      await account.approve();
      await hears(/^"Keyboard one"\n\$56\.00/);
      expect(heard().slice(-2)[0]).toBe("Shop is connected. I am getting the full price now.");
      expect(world.searches).toHaveLength(1);
    });

    it("is not over after a few minutes, and not after a restart", async () => {
      const { world, account, text, heard, hears, quiet, restart } = await openWithShop({ connectPageUrl: page });
      await text("keyboard");
      world.now += 3 * 60 * 60_000;
      const before = heard().length;
      await restart();
      await quiet();
      expect(heard()).toHaveLength(before);
      account.lastsMs = null;
      await account.approve();
      await hears(/^Shop is connected\. I am getting the full price now\./);
    });

    it("says that it worked to somebody who comes back to the link much later, and does not take their other words for it", async () => {
      const { world, account, text, heard, hears, quiet, restart } = await openWithShop({ connectPageUrl: page });
      expect(await text("link")).toEqual([PAGE("Connect your Shop account here:", false)]);
      expect(await text("it does not work")).toEqual([PAGE("Here is the link again. If it does not open, copy it into Safari:", false)]);
      expect((await text("thanks")).join()).not.toMatch(/Shop is connected|connections\/shop/);
      world.now += 60 * 60_000;
      expect((await text("done")).join()).not.toContain(page);
      world.now += 48 * 60 * 60_000;
      const before = heard().length;
      await restart();
      await quiet();
      expect(heard()).toHaveLength(before);
      account.lastsMs = null;
      await account.approve();
      await hears(/^Shop is connected\. Text me what you want\.$/);
    });

    it("names it to an owner whose connection has ended", async () => {
      const { world, account, text, heard, hears } = await openWithShop({ connectPageUrl: page });
      await text("keyboard");
      await account.approve();
      await hears(/^"Keyboard one"\n/);
      await text("yes");
      world.order = order();
      await hears(/^Ordered/);
      await account.end();
      await vi.waitFor(() => expect(heard().at(-1)).toBe(`Shop has ended our connection, so I cannot see news about your orders, such as a cancellation. Connect it again here:\n${page}`));
      expect((await text("usb hub under $70")).at(-1)).toBe(PAGE(`${FOUND} Shop has ended our connection. Connect it again here:`));
    });

    it("tells the owner's agent that the link keeps working", async () => {
      expect(accountContext(false, "page")).toMatch(/keeps working/);
      expect(accountContext(false, "page")).not.toMatch(/minutes|code/);
    });
  });

  it("stays silent after a stop, and leaves an open question alone", async () => {
    const { account, text, heard, quiet, claudeAsks } = await openWithShop();
    await text("keyboard");
    await text("stop");
    const before = heard().length;
    await account.approve();
    await quiet();
    expect(heard()).toHaveLength(before);
    await text("start");
    await claudeAsks("one");
    await vi.waitFor(() => expect(heard().at(-1)).toContain("Buy it?"));
    await account.disconnect();
    // The question comes last again, so that a YES cannot be meant for anything else.
    expect(await text("link")).toEqual([LINK(2, "Connect your Shop account here:", false), expect.stringContaining("is still waiting for your YES or NO.")]);
  });

  it("asks for the account when an agent on the website picked something, and goes on with that", async () => {
    const { account, claudeAsks, heard, hears, quiet, text, purchases } = await openWithShop();
    expect((await claudeAsks("one")).state).toBe("on_hold");
    await vi.waitFor(() => expect(heard()).toEqual([LINK(1, `${PICKED} ${NEEDED}`)]));
    await quiet();
    await account.approve();
    await hears(/^Claude wants to buy this for you:\n"Keyboard one"\n/);
    await text("yes");
    await hears(/^Pay \$56\.00/);
    expect(await purchases()).toHaveLength(1);
  });

  it("does not take a yes for the item while a link is out, because it can be about Shop", async () => {
    const { account, text, claudeAsks, heard, quiet, purchases } = await openWithShop();
    await account.approve();
    await claudeAsks("one");
    await vi.waitFor(() => expect(heard().at(-1)).toContain("Buy it?"));
    await account.disconnect();
    expect(await text("link")).toEqual([LINK(1, "Connect your Shop account here:", false), '"Keyboard one" for $56.00 is still waiting for your YES or NO.']);
    expect(await text("yes")).toEqual(['To be sure: reply YES again to buy "Keyboard one" for $56.00.']);
    expect((await purchases()).every(({ approval }) => approval === null)).toBe(true);
    // The same when the news that Shop is connected came just before it.
    await account.approve();
    await quiet();
    expect(heard().slice(-2)).toEqual(["Shop is connected. It ends the connection in 60 minutes, and I ask again when I need it.", '"Keyboard one" for $56.00 is still waiting for your YES or NO.']);
    // The YES from before that news does not count towards it.
    expect(await text("yes", { hurried: true })).toEqual([expect.stringMatching(/reply YES again to buy "Keyboard one"/)]);
    expect((await purchases()).every(({ approval }) => approval === null)).toBe(true);
    expect(await text("yes")).toEqual([expect.stringMatching(/^Pay \$56\.00/)]);
  });

  it("asks again when a yes comes right after the news that Shop is connected", async () => {
    const { account, text, claudeAsks, heard, quiet, purchases } = await openWithShop();
    await account.approve();
    await claudeAsks("one");
    await vi.waitFor(() => expect(heard().at(-1)).toContain("Buy it?"));
    await account.disconnect();
    await text("link");
    await account.approve();
    await quiet();
    expect(await text("yes", { hurried: true })).toEqual(['That came right after my last text, so to be sure: reply YES again to buy "Keyboard one" for $56.00.']);
    expect((await purchases()).every(({ approval }) => approval === null)).toBe(true);
  });

  it("keeps the item when the owner says once more that they are done, and names what a later done turns down", async () => {
    const { world, account, text, hears, quiet, purchases } = await openWithShop();
    await text("keyboard");
    await account.approve();
    await hears(/^"Keyboard one"\n/);
    await quiet();
    world.now += 8 * 60_000;
    expect(await text("I allowed it")).toEqual(['"Keyboard one" for $56.00 is still waiting for your YES or NO.']);
    expect(await text("done")).toEqual(['"Keyboard one" for $56.00 is still waiting for your YES or NO.']);
    expect(await text("link")).toEqual(["Shop is connected.", '"Keyboard one" for $56.00 is still waiting for your YES or NO.']);
    expect((await purchases()).map(({ state }) => state)).toEqual(["awaiting_approval"]);
    world.now += 5 * 60_000;
    expect(await text("done")).toEqual(['OK, I turned down "Keyboard one". Text me whenever you want something.']);
  });

  it("takes a second DONE right after Shop was connected for the end of everything", async () => {
    const { account, text, hears, quiet, purchases } = await openWithShop();
    await text("keyboard");
    await account.approve();
    await hears(/^"Keyboard one"\n/);
    await quiet();
    // The first one could still be about Shop.
    expect(await text("DONE")).toEqual(['"Keyboard one" for $56.00 is still waiting for your YES or NO.']);
    expect(await text("DONE")).toEqual(['OK, I turned down "Keyboard one". Text me whenever you want something.']);
    expect((await purchases()).map(({ state }) => state)).toEqual(["abandoned"]);
  });

  it("answers what the owner says about Shop, and never searches a store for it", async () => {
    const { world, account, text, purchases } = await openWithShop();
    await text("keyboard");
    for (const words of ["is this legit?", "what's shop?", "i dont have a shop account"]) expect(await text(words)).toEqual([expect.stringMatching(/^Many online stores use Shop [^]*NO to drop the item\.$/)]);
    for (const words of ["where is the link?", "link expired", "link pls", "resend link"]) expect((await text(words))[0]).toContain("Connect your Shop account here:");
    for (const words of ["I allowed it", "approved", "all set", "yeah its done", "sí"]) expect((await text(words))[0]).toContain("Shop is not connected yet. Do it here:");
    expect(await text("ok")).toEqual(["OK. I go on by myself as soon as Shop is connected. Text LINK for a link."]);
    expect(world.searches).toHaveLength(1);
    expect((await purchases()).map(({ state }) => state)).toEqual(["on_hold"]);
    expect(account.links).toBe(5);
    expect(await text("nvm")).toEqual([expect.stringContaining('I dropped "Keyboard one"')]);
    expect((await purchases()).map(({ state }) => state)).toEqual(["abandoned"]);
  });

  it("leaves a no to the agent's own question to the agent, and tells it what the owner has dropped", async () => {
    const { text, helperHeard, turns, picks, purchases } = await openWithHelper();
    turns.push(async () => (await picks("one"), "One."), async () => "Do you need it to be wireless?", async () => "Fine, with a cable then.", async () => "It is off.");
    await text("a keyboard");
    expect(await text("is it a good one?")).toEqual(["Claude: Do you need it to be wireless?"]);
    expect(await text("no")).toEqual(["Claude: Fine, with a cable then."]);
    expect(helperHeard[2]).toMatch(/\nThe owner texts: no$/);
    expect((await purchases())[0]?.state).toBe("on_hold");
    expect(await text("drop it")).toEqual([expect.stringContaining('I dropped "Keyboard one"')]);
    await text("is it still going on?");
    expect(helperHeard[3]).toMatch(/\n\[BrowserNet: the owner dropped your purchase pur_\w+ [^\n]*It is over\.\]\nThe owner texts: is it still going on\?$/);
    expect(helperHeard[3]).not.toContain("is on hold");
    await text("thanks for that one");
    expect(helperHeard[4]).not.toContain("dropped");
  });

  it("says when the owner declines at Shop, and when a link runs out that an item waits for", async () => {
    const { world, account, text, heard, quiet, purchases } = await openWithShop();
    await text("keyboard");
    await account.endLink("The connection was declined on Shop's page.");
    await quiet();
    expect(heard().at(-1)).toBe("The connection was declined on Shop's page. Text LINK for a new one, or NO to drop the item.");
    await text("link");
    world.now += 15 * 60_000;
    await account.endLink("The code expired before it was approved.");
    await quiet();
    expect(heard().at(-1)).toBe("My link for Shop has run out. Text LINK for a new one, or NO to drop the item.");
    expect(await text("no")).toEqual([expect.stringContaining('I dropped "Keyboard one"')]);
    expect((await purchases()).map(({ state }) => state)).toEqual(["abandoned"]);
    // Nobody waits for this one, and nobody was ever texted the other one.
    await text("link");
    world.now += 15 * 60_000;
    await account.endLink("The code expired before it was approved.");
    await account.endLink("Shop did not complete the sign-in.");
    await quiet();
    expect(heard().at(-1)).toContain("Connect your Shop account here:");
  });

  it("tells the agent when an item that had waited gets no price, also in the middle of a turn", async () => {
    const { world, account, text, helperHeard, turns, picks, purchases, receive, quiet } = await openWithHelper();
    let finish: (words: string) => void = () => undefined;
    turns.push(async () => (await picks("one"), "One."), () => new Promise((resolve) => (finish = resolve)), async () => "Then another one.");
    await text("a keyboard");
    world.failures.set("one", { code: "OUT_OF_STOCK", message: "Gone." });
    await receive("how long does it take?");
    await vi.waitFor(() => expect(helperHeard).toHaveLength(2));
    await account.approve();
    await vi.waitFor(async () => expect((await purchases())[0]?.state).toBe("failed"));
    finish("Two days.");
    await quiet();
    expect(helperHeard[2]).toMatch(/\n\[BrowserNet: there is no price for your purchase pur_\w+: OUT_OF_STOCK\. /);
  });

  it("gives up after a day, and says so", async () => {
    const world = new World();
    world.account = new FakeAccount(() => world.now);
    world.holdTtlMs = 300;
    const { text, hears, purchases } = await open(world);
    await text("keyboard");
    await hears(/^Your Shop account was not ready for a whole day, so I dropped the item\./);
    expect((await purchases()).map(({ state, failure }) => [state, failure?.code])).toEqual([["failed", "ACCOUNT_NOT_READY"]]);
  });
});

describe("talking while something waits for Shop", () => {
  const WAITS = '"Keyboard one" ($50.00 before delivery and taxes) is waiting for your Shop account. Text LINK for a link, ';

  it("keeps the item and searches for nothing, whatever small talk comes", async () => {
    const { world, text, purchases } = await openWithShop();
    await text("keyboard");
    for (const words of [
      "one sec", "in a minute", "I'll do it later", "wait", "not now", "on it", "ok will do",
      "it doesn't work", "the page is blank", "I did it but nothing happened", "already did",
      "what did you find?", "why?", "how?", "who is this?", "hi", "help", "options", "how long will the delivery take", "what item?", "for how long?",
      "the code is different", "it shows another code", "poster",
    ]) {
      expect(await text(words), words).toEqual([expect.stringContaining("Shop")]);
      expect(world.searches, words).toHaveLength(1);
      expect((await purchases()).map(({ state }) => state), words).toEqual(["on_hold"]);
    }
  });

  it.each(["no", "cancel it", "forget the keyboard", "I changed my mind", "I don't want it anymore"])("drops it at %j, also after something else was said", async (words) => {
    const { text, purchases } = await openWithShop();
    await text("keyboard");
    await text("why?");
    expect(await text(words)).toEqual(['OK, I dropped "Keyboard one". Text me whenever you want something.']);
    expect((await purchases()).map(({ state }) => state)).toEqual(["abandoned"]);
  });

  it("warns about a page with another code than the one in the text", async () => {
    const { text } = await openWithShop();
    await text("keyboard");
    expect(await text("it shows a different code")).toEqual([expect.stringMatching(/^Then do not allow it\./)]);
    // The one that is out, or it would not be the code that the owner sees at Shop.
    expect(await text("what's the code?")).toEqual([LINK(1, "Shop is not connected yet. Do it here:")]);
    expect(await text("link")).toEqual([LINK(2, "Connect your Shop account here:")]);
    expect(await text("the page is blank")).toEqual([LINK(3, "Here is a new link, in case it was that one. Connect your Shop account here:")]);
  });

  it("only looks for something else when told, and says what it drops for that", async () => {
    const { world, text, purchases } = await openWithShop();
    await text("keyboard");
    expect(await text("mouse")).toEqual([`${WAITS}NO to drop the item, or SEARCH to look for "mouse" instead.`]);
    // In between, the owner can ask what they like.
    await text("is this safe?");
    expect(await text("search")).toEqual(['OK, I dropped "Keyboard one".', expect.stringMatching(/^I found "Keyboard two", .* My last link for Shop works for that too\./)]);
    expect(world.searches.at(-1)).toMatchObject({ query: "mouse" });
    // No need to ask where it can be nothing else.
    expect(await text("a trackball instead")).toEqual(['OK, I dropped "Keyboard two".', expect.stringMatching(/^I found "Keyboard three"/)]);
    expect(world.searches.at(-1)).toMatchObject({ query: "trackball" });
    expect((await purchases()).map(({ state }) => state)).toEqual(["on_hold", "abandoned", "abandoned"]);
  });

  it("keeps the item when nothing else is found, or nobody can look", async () => {
    const { world, text, purchases } = await openWithShop();
    await text("keyboard");
    world.products = [];
    expect(await text("find me a teapot")).toEqual(['I found nothing for "teapot". "Keyboard one" is still waiting for your Shop account.']);
    world.catalog.search = async () => Promise.reject(new CatalogError("UNAVAILABLE", "Shop's catalog did not answer. Try again in a moment."));
    expect(await text("a teapot under $20")).toEqual(["Shop's catalog did not answer. Try again in a moment. \"Keyboard one\" is still waiting for your Shop account."]);
    expect((await purchases()).map(({ state }) => state)).toEqual(["on_hold"]);
  });

  it("offers the next one, or one in another color, before there is a price", async () => {
    const { world, text } = await openWithShop();
    await text("keyboard");
    expect(await text("next")).toEqual([expect.stringMatching(/^I found "Keyboard two", /)]);
    expect(await text("in blue")).toEqual(['OK, I dropped "Keyboard two".', expect.stringMatching(/^I found "Keyboard three", /)]);
    expect(world.searches.at(-1)).toMatchObject({ query: "keyboard in blue" });
  });

  it("drops one item at a time, and names it", async () => {
    const { text, turns, picks, claudeAsks, heard, quiet, purchases } = await openWithHelper();
    turns.push(async () => (await picks("one"), "One."));
    await text("a keyboard");
    await claudeAsks("two");
    await vi.waitFor(() => expect(heard().at(-1)).toMatch(/^Claude picked "Keyboard two", .* or NO to drop "Keyboard two"\.$/));
    await quiet();
    expect(await text("no")).toEqual(['OK, I dropped "Keyboard two". "Keyboard one" is still open. Text NO to drop that too.']);
    expect((await purchases()).map(({ state }) => state)).toEqual(["abandoned", "on_hold"]);
    expect(await text("no")).toEqual(['OK, I dropped "Keyboard one". Text me whenever you want something.']);
  });

  it("drops the one that is named, and asks when that is not clear", async () => {
    const { text, claudeAsks, heard, quiet, purchases } = await openWithShop();
    await text("keyboard");
    await claudeAsks("two");
    await vi.waitFor(() => expect(heard().at(-1)).toContain('Claude picked "Keyboard two"'));
    await quiet();
    expect(await text("forget the keyboard")).toEqual(['"Keyboard two" and "Keyboard one" are waiting for your Shop account. Text LINK for a link, or NO to drop "Keyboard two".']);
    expect(await text("forget the first one")).toEqual([expect.stringContaining('I dropped "Keyboard one".')]);
    expect((await purchases()).map(({ state }) => state)).toEqual(["on_hold", "abandoned"]);
  });

  it("does not buy or look for what was meant for an agent that did not answer", async () => {
    const { world, text, turns, picks, purchases } = await openWithHelper();
    turns.push(async () => (await picks("one"), "One."), () => Promise.reject(new HelperError("You have reached your limit.")), () => Promise.reject(new HelperError("You have reached your limit.")));
    await text("a keyboard");
    expect(await text("how long will the delivery take")).toEqual(['Claude did not answer. You have reached your limit. "Keyboard one" (picked by Claude, $50.00 before delivery and taxes) is waiting for your Shop account. Text LINK for a link, or NO to drop the item.']);
    expect(world.searches).toEqual([]);
    expect((await purchases()).map(({ state }) => state)).toEqual(["on_hold"]);
    // A new wish is not about what the agent picked. Both wait after it.
    expect(await text("find me a mouse under $90")).toEqual([expect.stringContaining("I answer this one myself"), expect.stringMatching(/^I found "Keyboard one", .* or NO to drop "Keyboard one"\.$/)]);
  });

  it("keeps what BrowserNet itself found when the agent answers again, and tells the agent about it", async () => {
    const { account, text, turns, helperHeard, hears, purchases } = await openWithHelper();
    turns.push(() => Promise.reject(new HelperError("You have reached your limit.")), async () => "Shop is a checkout that many stores use.");
    await text("a keyboard");
    expect(await text("what is that about?")).toEqual(["Claude: Shop is a checkout that many stores use."]);
    expect(helperHeard[1]).toContain('[BrowserNet: something that BrowserNet itself found for the owner also waits for their Shop account ("Keyboard one"). You cannot change that one.]');
    await account.approve();
    await hears(/^"Keyboard one"\n\$56\.00/);
    expect((await purchases()).map(({ state }) => state)).toEqual(["awaiting_approval"]);
  });

  it("does not search for small talk while there is a question either", async () => {
    const { world, account, text, purchases } = await openWithShop();
    await account.approve();
    await text("keyboard");
    expect(await text("one sec")).toEqual([expect.stringMatching(/^Take your time\./)]);
    expect(await text("sí, listo")).toEqual([expect.stringMatching(/^(?:I only understand plain answers|"Keyboard one" for)/)]);
    expect(world.searches).toHaveLength(1);
    expect(await text("forget the keyboard")).toEqual(['OK, I turned down "Keyboard one". Text me whenever you want something.']);
    expect(await text("one sec")).toEqual([expect.stringMatching(/^Take your time\./)]);
    expect(world.searches).toHaveLength(1);
    expect((await purchases()).map(({ state }) => state)).toEqual(["abandoned"]);
  });

  it("says what the words do now when the owner asks for help", async () => {
    const { text, turns, picks } = await openWithHelper();
    turns.push(async () => (await picks("one"), "One."));
    await text("a keyboard");
    expect(await text("help")).toEqual(['"Keyboard one" is waiting for your Shop account. LINK gets you a link for it, DONE has me look again, and NO drops the item. STOP ends all texts from me. Text anything else in your own words, and Claude answers. Nothing is bought before your YES.']);
  });

  it("gets along without a name for the item", async () => {
    const { world, text, claudeAsks, heard, quiet } = await openWithShop();
    world.isListed = false;
    expect(await text("keyboard")).toEqual([LINK(1, `I found something for you. ${NEEDED}`)]);
    expect(await text("what item?")).toEqual(["Your item is waiting for your Shop account. Text LINK for a link, or NO to drop the item."]);
    await claudeAsks("two");
    await vi.waitFor(() => expect(heard().at(-1)).toBe("Claude picked something for you. My last link for Shop works for that too. Text LINK for a new one, or NO to drop the last one."));
    await quiet();
    expect(await text("which items?")).toEqual(["2 items are waiting for your Shop account. Text LINK for a link, or NO to drop the last one."]);
    expect(await text("no")).toEqual(["OK, I dropped your item. Your item is still open. Text NO to drop that too."]);
  });

  it("sends the link again after a stop and a start", async () => {
    const { text, claudeAsks, heard, quiet } = await openWithShop();
    await claudeAsks("one");
    await vi.waitFor(() => expect(heard()).toHaveLength(1));
    await quiet();
    await text("stop");
    expect(await text("start")).toEqual(["I am back. Text me what you want, or HELP.", LINK(1, `${PICKED} ${NEEDED}`)]);
  });

  it("tells a phone that was connected later about the link that it never had", async () => {
    const { world, shopper, turns, claudeAsks, heard, quiet } = await openWithHelper();
    await claudeAsks("one");
    await vi.waitFor(() => expect(heard()).toHaveLength(1));
    const [shown] = shopper().conversation().messages;
    /** What reached the phone, and a while after the text before. */
    const take = async (id: string, words: string, reached: string[]): Promise<string[]> => {
      await quiet();
      world.now += 60_000;
      const before = heard().length;
      await shopper().take({ id, text: words, shownFor: (messageId) => (reached.includes(messageId) ? 50_000 : null) });
      await quiet();
      return heard().slice(before);
    };
    turns.push(async () => "Hello!", async () => "Fine.");
    expect(await take("p1", "hi there", [])).toEqual(["Claude: Hello!", LINK(1, `${PICKED} ${NEEDED}`)]);
    // Once is enough.
    const reached = shopper().conversation().messages.map(({ id }) => id).filter((id) => id !== shown?.id);
    expect(await take("p2", "how are you?", reached)).toEqual(["Claude: Fine."]);
  });

  it("is honest about an order that it cannot follow", async () => {
    const { world, account, text, hears } = await openWithShop();
    await account.approve();
    await text("keyboard");
    await text("yes");
    await hears(/^Pay /);
    await account.end();
    world.order = order();
    await hears(/^Ordered: "Keyboard one" .* I am not connected to Shop, so I cannot see if anything changes\. Text LINK to connect me again\.$/);
  });

  it("answers a second yes while it prepares the payment, and asks the next question only after that", async () => {
    const { world, account, text, receive, claudeAsks, heard, quiet } = await openWithShop();
    await account.approve();
    await text("keyboard");
    await claudeAsks("two");
    let pay: () => void = () => undefined;
    const execute = world.route.execute;
    world.route.execute = async (...args) => (await new Promise<void>((resolve) => (pay = resolve)), execute(...args));
    const before = heard().length;
    await quiet();
    world.now += 10_000;
    await receive("yes");
    await receive("yes");
    await vi.waitFor(() => expect(heard().slice(before)).toEqual(["I am on it. Give me a moment."]));
    pay();
    await vi.waitFor(() => expect(heard()).toHaveLength(before + 3));
    expect(heard().slice(before + 1)).toEqual([expect.stringMatching(/^Pay \$56\.00 for "Keyboard one"/), expect.stringMatching(/^Claude wants to buy this for you:\n"Keyboard two"/)]);
  });
});

describe("what a text says about Shop", () => {
  it.each([
    ["Link", "link"], ["connect shop.", "link"], ["where is the link?", "link"], ["link expired", "link"], ["link pls", "link"], ["resend link", "link"], ["the link doesn't work", "link"], ["how do i connect it?", "link"],
    ["DONE", "ready"], ["it’s connected", "ready"], ["👍", "ready"], ["sí", "ready"], ["listo", "ready"], ["I allowed it", "ready"], ["allowed", "ready"], ["approved", "ready"], ["ok connected", "ready"], ["yeah its done", "ready"], ["all set", "ready"], ["just connected it", "ready"], ["is it connected?", "ready"],
    ["No", "drop"], ["forget it", "drop"], ["nvm", "drop"],
    ["is this legit?", "talk"], ["what's shop?", "talk"], ["i dont have a shop account", "talk"], ["it's not allowed", "talk"], ["should i allow it?", "talk"], ["is it safe?", "talk"],
    ["cancel it", "drop"], ["ok forget it", "drop"], ["I don't want it anymore", "drop"], ["changed my mind", "drop"], ["forget the socks", "drop_named"], ["drop my last one", "drop_named"],
    ["already did", "ready"], ["I did it but nothing happened", "ready"], ["I added it", "ready"], ["I updated my address", "ready"],
    ["one sec", "later"], ["give me 5 minutes", "later"], ["I'll do it tomorrow", "later"], ["will do", "later"], ["wait", "later"],
    ["the code is different", "other_code"], ["it's a different code!", "other_code"], ["the codes don't match", "other_code"], ["there is no code", "other_code"], ["where is the code?", "code"], ["what's the code?", "code"], ["is the code safe?", "talk"],
    ["wait, no", null], ["cancel", null], ["did you find it", null], ["5 minute timer", null], ["it's not working", "trouble"], ["the page is blank", "trouble"], ["it says error", "trouble"], ["it says the code is invalid", "trouble"], ["why?", "talk"], ["do I have to?", "talk"], ["how much is it?", null], ["how about a teapot?", null], ["done, what now?", "ready"], ["sure", "later"],
    ["next", null], ["ok", null], ["stop", null], ["a safe for my papers", null], ["shop vac under $90", null], ["quiet keyboard", null],
  ])("reads %j as %s", (text, meaning) => expect(readAboutShop(text)).toBe(meaning));

  it.each([
    ["find me a mouse", true], ["I need a warm hat", true], ["a mug instead", true], ["mouse under $20", true], ["how about a teapot?", true],
    ["mouse", false], ["one sec", false], ["I need a minute", false], ["i need some help", false], ["find the link", false], ["I want to think about it", false], ["why is it $20?", false], ["what should I do instead?", false],
  ])("tells whether %j can only be a search: %s", (text, isSearch) => expect(isClearlySearch(text)).toBe(isSearch));
});
