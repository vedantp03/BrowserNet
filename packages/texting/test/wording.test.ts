import { describe, expect, it } from "vitest";
import { helperText, theirWords } from "../src/wording.ts";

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
    const started = performance.now();
    const long = theirWords(`${"a.b-".repeat(200_000)}evil.example/pay`, 100);
    expect(long).toHaveLength(100);
    expect(long).not.toMatch(LINK);
    expect(theirWords("a".repeat(500_000), 100)).toHaveLength(100);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
