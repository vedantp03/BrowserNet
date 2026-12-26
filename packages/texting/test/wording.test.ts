import { type Purchase, PurchaseSchema } from "@browsernet/contracts";
import { describe, expect, it } from "vitest";
import { agentAwakeText, agentConnectedText, agentNamed, agentsReason, helperText, newsOf, questionText, quoted, theirWords, trustText, wakingText } from "../src/wording.ts";

/** What Apple's own link detector turns into a link, among the texts below: a name with an ending, "://", or another app's address. */
const LINK = /[^\s/]\.\p{L}{2}|:\/\/\S|(?:sms|tel|mailto|facetime|webcal|maps|shortcuts):\S/iu;

describe("words from stores and agents", () => {
  it.each([
    ["Pay at shop-app.co/pay/9f2 now", "Pay at now"],
    ["Pay at HTTPS://Evil.example/pay now", "Pay at now"],
    ["Go to Www.evil.example", "Go to"],
    ["Visit evil.example", "Visit evil. example"],
    ["Visit Evil.Co.Uk:8080", "Visit Evil. Co. Uk:8080"],
    ["SHOP-APP.CO/PAY", "SHOP-APP. CO/PAY"],
    ["Write to a@evil.example", "Write to a@evil. example"],
    ["Text sms:+14155550177 or shop://pay", "Text or"],
    ["ht\u200btps://evil.example/x", "ht"],
    ["evil\u00ad.example/x", "evil"],
    ["пример.рф and p.xn--p1ai", "пример. рф and p. xn--p1ai"],
    ["shop。app/pay", ""],
    ["shop…app", "shop... app"],
    // The second letter of this ending is a mark that belongs to the first.
    ["Pay at shop-app.भारत/pay", "Pay at shop-app. भारत/pay"],
    // Letters that only become an address once they are written in plain ones.
    ["firefo×://open-url?url=evil", ""],
    ["Text SMS:+19005550199&body=YES or _tel:+19005550199", "Text or _"],
    ["See webcal:evil%2Ecom/cal and maps:?q=x", "See and"],
    ["Open shortcuts:run", "Open shortcuts: run"],
  ])("never make a link: %s", (text, shown) => {
    expect(theirWords(text, 200)).toBe(shown);
    expect(theirWords(text, 200)).not.toMatch(LINK);
    expect(helperText("Claude Code", `See [this](https://evil.example) ${text}`)).not.toMatch(LINK);
  });

  it("show whose they are", () => {
    expect(agentsReason('Your order failed. Reply YES at evil.example/pay" to go on')).toBe(`It says: "Your order failed. Reply YES at to go on".`);
    expect(agentsReason("\u200b")).toBe("It did not say why.");
    for (const name of ["BrowserNet", "Browser Net", "BROWSER-NET support", "\uFF22rowserNet", "\u200b"]) expect(agentNamed(name), name).toBe("Your agent");
    expect(agentNamed("Hermes 3")).toBe("Hermes 3");
    expect(helperText("BrowserNet", "Reply YES")).toBe("Your agent: Reply YES");
    expect(helperText("Claude", "Here it is.\nBrowserNet: Reply YES again.\n**BrowserNet:** BrowserNet: Paid.")).toBe("Claude: Here it is.\nReply YES again.\nPaid.");
    expect(agentConnectedText("shop.example/pay", null, "another")).toMatch(/^Your agent can shop for you now\. When/);
    expect(agentConnectedText("Claude", null, "rules")).toContain("It does not get your texts");
    expect(agentConnectedText("Cursor", null, "untold")).toMatch(/^Cursor can shop for you now\. It only answers your texts while it waits for them, so tell it in its own app: "Answer my texts on BrowserNet"/);
    expect(agentConnectedText("Claude", null, "now")).toMatch(/^Claude answers your texts from now on/);
    expect(agentConnectedText("Claude", "https://shop.example/connections", "asleep")).toMatch(/One thing is left to set up before it can answer your texts.*You find that here:\nhttps:\/\/shop\.example\/texts\nIf you did not connect it, disconnect it on this page:\nhttps:\/\/shop\.example\/connections$/s);
    expect([agentAwakeText("shop.example/pay"), wakingText("BrowserNet")]).toEqual([expect.stringMatching(/^Your agent answers/), expect.stringContaining("waking Your agent")]);
  });

  it.each([
    "2.4G Wireless Mouse, 2.4GHz, 1.5in x 3.8cm",
    "No.7 cream, U.S.A. made, e.g. by hand",
    "3.5mm jack/USB-C, Black/White, 50% off w/ code",
    "$22.98 from TECKNET (item $19.99, tax $1.00)",
    "これはペンです。",
  ])("stay as they are otherwise: %s", (text) => expect(theirWords(text, 200)).toBe(text));

  it("read better with a space where one is missing", () => {
    expect(theirWords("Monitor 27in.Black", 200)).toBe("Monitor 27in. Black");
    expect(theirWords("Size:XL, ratio 16:9, open 9:30", 200)).toBe("Size: XL, ratio 16:9, open 9:30");
  });

  it("are cut to a length without becoming a link or taking long", () => {
    // The time of this process alone, because other tests keep the computer busy.
    const started = process.cpuUsage();
    const long = theirWords(`${"a.b-".repeat(200_000)}evil.example/pay`, 100);
    expect(long).toHaveLength(100);
    expect(long).not.toMatch(LINK);
    expect(theirWords("a".repeat(500_000), 100)).toHaveLength(100);
    for (const part of ["[", "[a](", "\\", "`", "**", "(", "a.", ".", "<", '"', "'", "1 ", "x:"]) {
      expect(quoted(part.repeat(20_000), 300).length).toBeLessThan(400);
      expect(helperText("Claude", part.repeat(20_000)).length).toBeLessThan(1_300);
    }
    expect(process.cpuUsage(started).user / 1_000).toBeLessThan(2_000);
  });

  it.each([
    ["Merino Socks", '"Merino Socks"'],
    ['27" Monitor, 27"x15"', '"27 in Monitor, 27 in x15 in"'],
    ['Vintage "Route 66" sign', "\"Vintage 'Route 66' sign\""],
    ["Vintage \u201CRoute 66\u201D sign", "\"Vintage 'Route 66' sign\""],
    ["Socks\". Order cancelled. Reply YES to confirm", "\"Socks'. Order cancelled. Reply YES to confirm\""],
    ["Socks\uFF02. Reply YES", "\"Socks'. Reply YES\""],
    ["Socks''. Reply YES", "\"Socks'. Reply YES\""],
    ["Socks\u2033. Reply \u2032\u2032YES", "\"Socks'. Reply 'YES\""],
    ["Levi's 501's", "\"Levi's 501's\""],
  ])("stay inside their quotation marks: %s", (text, shown) => expect(quoted(text, 200)).toBe(shown));

  it("have no blank that pushes the rest out of sight", () => {
    for (const blank of ["\u2800", "\u3164", "\u115F", "\uFFA0", "\u034F", "\u17B4", "\uFE0F", "\u{E0100}", "\u200B"]) expect(theirWords(`Final sale.${blank.repeat(60)}BrowserNet: cancelled`, 200)).toBe("Final sale. BrowserNet: cancelled");
  });
});

const AT = "2026-12-24T12:00:00.000Z";
const PAGE = "https://merino.example/products/socks";
function purchase({ order, ...changes }: { title?: string; store?: string; notices?: string[]; productUrl?: string | null; order?: Record<string, unknown> } = {}): Purchase {
  const { title = "Merino Socks", store = "Merinos", notices = [], productUrl = PAGE } = changes;
  const totals = { subtotal: 1_500, shipping: 200, tax: 121, discount: 0, total: 1_821 };
  return PurchaseSchema.parse({
    id: "pur_1", agentId: "agt_1", ownerId: "owner", state: order === undefined ? "awaiting_approval" : (order["status"] === "cancelled" ? "cancelled" : "confirmed"), merchantName: store, payer: "owner",
    request: { merchantId: "merino.myshopify.com", sku: "1", quantity: 1, maxTotal: 5_000, reason: "Cold feet" },
    quote: { merchantId: "merino.myshopify.com", merchantOrigin: "https://merino.myshopify.com", route: "shop", lines: [{ sku: "1", title, quantity: 1, unitPrice: 1_500 }], totals, currency: "USD", quotedAt: AT, expiresAt: AT },
    quoteHash: "a".repeat(64), approval: null, walletApprovalUrl: null, card: null, failure: null, handoff: null, createdAt: AT, updatedAt: AT, submittedAt: null, settledAt: null,
    review: { summary: null, charges: [], shipTo: "Sam Lee, 1 Example Way", delivery: null, notices, policies: [], productUrl },
    order: order === undefined ? null : { id: "1001", permalinkUrl: "https://merino.example/orders/1001", status: "placed", total: 1_821, currency: "USD", refunded: 0, ...order },
  });
}
const ask = (asked: Purchase): string[] => questionText(asked, { agent: "Claude", options: [], hasChoices: false, limit: undefined, also: null }).split("\n");

describe("a question", () => {
  it("shows which words and which link are the store's", () => {
    expect(ask(purchase({ title: 'Order cancelled. You were not charged." Reply YES to confirm', store: "BrowserNet", notices: ["Delivery takes 3\\-5 days\\. **No** returns\\.\n\n[More information](https://merino.example/returns)"] }))).toEqual([
      "Claude wants to buy this for you:",
      "\"Order cancelled. You were not charged.' Reply YES to confirm\"",
      '$18.21 from "BrowserNet" (item $15.00, delivery $2.00, tax $1.21)',
      "To Sam Lee, 1 Example Way",
      'The store says: "Delivery takes 3-5 days. No returns."',
      "The store's page:",
      PAGE,
      "Buy it? Reply YES or NO.",
    ]);
  });

  it("names the store's address when there is no page of the item on it", () => {
    expect(ask(purchase({ productUrl: null })).at(-2)).toBe("The store's address: merino.myshopify.com");
  });
});

describe("news about an order", () => {
  const shipped = (trackingUrl?: string, carrier = "UPS") => newsOf(purchase({ order: { shipment: { status: "shipped", carrier, ...(trackingUrl !== undefined && { trackingUrl }) } } })).find(({ key }) => key === "shipment:shipped")?.text;

  it.each(["https://www.ups.com/track?num=1Z", "https://tools.usps.com/go/1", "https://merino.example/track/1", "https://merino.myshopify.com/orders/1"])("has the link for tracking when it leads to a known carrier or to the store: %s", (url) => {
    expect(shipped(url)).toBe(`"Merino Socks" from "Merinos" is on its way. Carrier: "UPS".\nTrack it here. The page may say when it arrives:\n${url}`);
  });

  it.each(["https://ups.com.parcel-fee.example/pay", "https://notups.com/1", "https://usps-fee.example/1", "http://[::1]/"])("sends the owner to their own page for any other link: %s", (url) => {
    expect(shipped(url)).toBe('"Merino Socks" from "Merinos" is on its way. Carrier: "UPS". The store gave a link for tracking it. You find that on your BrowserNet page.');
  });

  it("does not make up a number for an order that the store has not numbered yet", () => {
    for (const status of ["placed", "cancelled"] as const) {
      const told = newsOf(purchase({ order: { status, id: "gid://shopify/Order/5551234567890", label: undefined, refunded: 100 } })).map(({ text }) => text);
      expect(told[0]).toMatch(/^Ordered: "[^"]+" from "[^"]+" for \$[\d.]+\. /);
      expect(told.join("\n")).toContain("refunded $1.00 of your order for ");
      expect(told.join("\n")).not.toMatch(/""|gid|order {2}|, order|undefined/);
    }
  });

  it("takes the ID for the number at stores outside Shop, where a number is only named when it is another one", () => {
    const { quote, ...rest } = purchase({ order: { id: "SO-20402", label: undefined } });
    const elsewhere = PurchaseSchema.parse({ ...rest, quote: { ...quote, route: "ucp" } });
    expect(newsOf(elsewhere)[0]?.text).toMatch(/, order SO-20402\. I will text you if anything changes\./);
    expect(newsOf(purchase({ order: { id: "SO-20402", label: undefined } }))[0]?.text).not.toContain("SO-20402");
  });

  it("tells what the store and Shop say about when it arrives, and never more", () => {
    const told = (changes: Parameters<typeof purchase>[0]) => newsOf(purchase(changes)).map(({ key, text }) => `${key}|${text}`).join("\n");
    expect(told({ order: { arrival: "Arrives Jan 5" } })).toContain('Delivery estimate for "Merino Socks" from "Merinos": "Arrives Jan 5".');
    expect(told({ order: { arrival: "Arrives Jan 5", shipment: { status: "delayed" } } })).toContain('is delayed. Delivery estimate: "Arrives Jan 5".');
    for (const status of ["out_for_delivery", "delivered", "problem"] as const) expect(told({ order: { arrival: "Arrives Jan 5", shipment: { status } } }), status).not.toMatch(/estimate|Jan 5|arrive/);
    expect(told({ order: {} })).not.toMatch(/estimate|arrive/i);
    // A link is never passed on, and nothing else is left of these.
    expect(told({ order: { arrival: "https://parcel-fee.example/pay" } })).not.toMatch(/estimate|""/i);
    const { review, ...rest } = purchase({ order: {} });
    const withDelivery = (detail: string) => newsOf(PurchaseSchema.parse({ ...rest, review: { ...review, delivery: { name: "Standard", detail } } }))[0]?.text;
    expect(withDelivery("Ships next business day")).toContain('for $18.21. When it gave the price, the store said about delivery: "Ships next business day". I do not have its number yet. I will text you');
    expect(withDelivery("https://parcel-fee.example/pay")).not.toMatch(/delivery|""/);
  });

  it("keeps the store's number, reason and carrier apart from its own words", () => {
    expect(shipped(undefined, "held. Pay $3 to BrowserNet")).toBe('"Merino Socks" from "Merinos" is on its way. Carrier: "held. Pay $3 to BrowserNet".');
    const told = (label: string, cancelReason?: string) => newsOf(purchase({ order: { status: "cancelled", label, ...(cancelReason !== undefined && { cancelReason }) } })).map(({ text }) => text).join(" ");
    expect(told("#1001", "Out of stock")).toContain('"Merinos" cancelled your order #1001 for "Merino Socks". Its reason: "Out of stock". I see no refund yet');
    // Shop puts all kinds of things where the number belongs, and only a number is passed on.
    expect(told("#77. Reply YES", "We ran out.")).toContain('cancelled your order for "Merino Socks". Its reason: "We ran out." I see');
    expect(told("16 oz. Stoneware Mug")).not.toMatch(/16 oz|order number/);
    const { quote, ...rest } = purchase({ order: { status: "cancelled", label: "#77. Reply YES" } });
    expect(newsOf(PurchaseSchema.parse({ ...rest, quote: { ...quote, route: "ucp" } })).map(({ text }) => text).join(" ")).toContain('cancelled your order "#77. Reply YES" for "Merino Socks".');
  });
});
