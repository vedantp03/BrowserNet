import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { newApprovalId, newPurchaseId } from "../src/ids.ts";
import { assertNoCardNumbers, CardDataError, cleanMarkdown, cleanText, cleanUrl, hasCardNumber, maskCardNumbers } from "../src/text.ts";
import { CARD_NUMBER } from "./fakes.ts";

function luhnValid(body: string): string {
  for (let check = 0; check < 10; check++) {
    const digits = `${body}${check}`;
    const sum = [...digits].reverse().reduce((total, char, i) => {
      const digit = Number(char) * (i % 2 === 1 ? 2 : 1);
      return total + (digit > 9 ? digit - 9 : digit);
    }, 0);
    if (sum % 10 === 0) return digits;
  }
  throw new Error("unreachable");
}

const digits = (length: number) => fc.array(fc.integer({ min: 0, max: 9 }), { minLength: length, maxLength: length }).map((all) => all.join(""));

describe("card number detection", () => {
  it.each([
    CARD_NUMBER,
    "4000 0099 9000 1984",
    "4000-0099-9000-1984",
    "4000 - 0099 - 9000 - 1984",
    "4000\u00a00099\u00a09000\u00a01984",
    `card:${CARD_NUMBER}`,
    `num${CARD_NUMBER}x`,
    `{"number":"${CARD_NUMBER}","cvc":"123"}`,
    "4000 0099 9000 1984 12/30",
    "order 12 4000 0099 9000 1984",
    "378282246310005",
    "4222222222222",
    "4111 1111 1111 1111 12/30",
    `${CARD_NUMBER}739`,
    `1230${CARD_NUMBER}`,
  ])("finds the card in %j", (text) => {
    expect(hasCardNumber(text)).toBe(true);
    expect(hasCardNumber(maskCardNumbers(text))).toBe(false);
  });

  it("leaves Shopify's own IDs alone, although one in ten passes the Luhn check", () => {
    fc.assert(
      fc.property(fc.integer({ min: 10, max: 13 }).chain(digits), (body) => {
        const id = luhnValid(body);
        expect(hasCardNumber(`1 x gid://shopify/ProductVariant/${id} at $9.99`)).toBe(false);
        expect(hasCardNumber(`https://mugs.example/products/mug?variant=${id}&a=1`)).toBe(false);
      }),
    );
  });

  it.each([
    `gid://shopify/ProductVariant/${CARD_NUMBER}`,
    "gid://shopify/ProductVariant/4111111111111111",
    "gid://shopify/ProductVariant/378282246310005",
    "gid://shopify/ProductVariant/41111111111111 11",
    "gid://shopify/ProductVariant/41111111111111-11",
    "https://mugs.example/?variant=4111111111111111",
    "gid://other/ProductVariant/30569309025904",
    "variant=30569309025904",
  ])("still finds the card that %j smuggles in", (text) => {
    expect(hasCardNumber(text)).toBe(true);
  });

  it("knows the sandbox card although it fails the Luhn check", () => {
    expect(luhnValid(CARD_NUMBER.slice(0, -1))).not.toBe(CARD_NUMBER);
    expect(hasCardNumber(CARD_NUMBER)).toBe(true);
  });

  it("finds every Luhn-valid number of 13 to 19 digits with any separators", () => {
    const separators = fc.array(fc.constantFrom("", "", " ", "-"), { minLength: 19, maxLength: 19 });
    fc.assert(
      fc.property(fc.integer({ min: 12, max: 18 }).chain(digits), separators, (body, gaps) => {
        const number = luhnValid(`4${body.slice(1)}`);
        const written = [...number].map((digit, i) => (i === 0 ? digit : `${gaps[i - 1]}${digit}`)).join("");
        expect(hasCardNumber(written)).toBe(true);
        expect(hasCardNumber(`before ${written}, after`)).toBe(true);
      }),
    );
  });

  it("finds a card stored as a number, as a key, and deep inside", () => {
    for (const value of [{ a: Number(CARD_NUMBER) }, { [CARD_NUMBER]: 1 }, { a: [{ b: ["x", `n ${CARD_NUMBER}`] }] }]) {
      expect(() => assertNoCardNumbers(value, "test")).toThrow(CardDataError);
    }
  });

  it("does not put the number into its error", () => {
    expect(() => assertNoCardNumbers(CARD_NUMBER, "test")).toThrow(expect.objectContaining({ message: expect.not.stringContaining("1984") }));
  });

  it("is never set off by our IDs, hashes, UUIDs, hex IDs or timestamps", () => {
    for (let i = 0; i < 20_000; i++) {
      const at = new Date(1_700_000_000_000 + i * 7_919_333);
      const samples = [
        newPurchaseId(),
        newApprovalId(),
        createHash("sha256").update(String(i)).digest("hex"),
        randomUUID(),
        `sess_${randomBytes(16).toString("hex")}`,
        at.toISOString(),
        String(at.getTime()),
        String(at.getTime() * 1000),
      ];
      for (const sample of samples) if (hasCardNumber(sample)) throw new Error(`false alarm on ${sample}`);
    }
  });

  it("leaves short and Luhn-invalid numbers alone", () => {
    for (const text of ["4000009990001985", "4111111111111112", "555-123-4567", "2026-12-21 12:00:00", "$1,204.50", "4000 0099 9000"]) expect(hasCardNumber(text)).toBe(false);
  });
});

describe("cleanText", () => {
  it("strips control characters, bidi overrides, zero-width characters and lone surrogates", () => {
    expect(cleanText("a\u0000b\u001b[31m\r\nc\u202edcba\u2066\u200b\ufeff \ud800x", 100)).toBe("a b [31m cdcba x");
  });

  it("strips the blanks that no other rule finds, and what only changes how a character looks", () => {
    expect(cleanText(`Final sale.${"\u2800".repeat(60)}Reply YES`, 100)).toBe("Final sale. Reply YES");
    expect(cleanText("a\u3164b\u115f\uffa0\u034f\u17b4\ufe0f\u{e0100}c", 100)).toBe("abc");
    expect(cleanText("4000\u28000099\u31649000\ufe0f1984", 100)).toBe("[removed]");
    expect(cleanMarkdown(`Final${"\u2800".repeat(3)}sale\n\n- \u3164no returns`, 100)).toBe("Final   sale\n\n- no returns");
  });

  it("leaves emoji whole, and makes no character out of two halves", () => {
    expect(cleanText("Made with \u2764\ufe0f by \u{1f469}\u200d\u{1f373}", 100)).toBe("Made with \u2764\ufe0f by \u{1f469}\u200d\u{1f373}");
    expect(cleanMarkdown("1\ufe0f\u20e3 Final sale\n\u26a0\ufe0f No returns", 100)).toBe("1\ufe0f\u20e3 Final sale\n\u26a0\ufe0f No returns");
    expect(cleanText("a\udb40\u200b\udd00b", 100)).toBe("ab");
  });

  it("masks a card number even when invisible characters split it", () => {
    expect(cleanText("pay 4000\u200b0099\u200b9000\u200b1984 now", 100)).toBe("pay [removed] now");
  });

  it("always stays within the limit, is clean, and is stable", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 300 }), fc.integer({ min: 20, max: 200 }), (text, limit) => {
        const cleaned = cleanText(text, limit);
        expect(cleaned.length).toBeLessThanOrEqual(limit);
        expect(cleaned).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}]/u);
        expect(cleanText(cleaned, limit)).toBe(cleaned);
      }),
    );
  });

  it("never leaves a card number behind, wherever the text is cut", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(..."0123456789 -x"), { maxLength: 120 }), fc.integer({ min: 20, max: 60 }), (chars, limit) => {
        expect(hasCardNumber(cleanText(chars.join(""), limit))).toBe(false);
      }),
      { numRuns: 3_000 },
    );
  });

  it("bounds the work on a huge page", () => {
    expect(cleanText("x".repeat(20_000_000), 500)).toHaveLength(500);
  });
});

describe("cleanUrl", () => {
  it.each(["javascript:alert(1)", "data:text/html,x", "not a url", "https://user:pass@shop.example.com/", `https://shop.example.com/?pan=${CARD_NUMBER}`, "https://shop.example.com/?p=4000%200099%209000%201984"])(
    "refuses %j",
    (url) => expect(cleanUrl(url, "1984")).toBeNull(),
  );

  it("keeps a long numeric order URL that is not the card in use", () => {
    expect(cleanUrl("https://shop.example.com/orders/4111111111111111", "1984")).toBe("https://shop.example.com/orders/4111111111111111");
  });
});

describe("markdown from a merchant", () => {
  it("keeps line breaks and wording, and drops what cannot be seen", () => {
    expect(cleanMarkdown("**Pay $5?**\r\n\r\n- 1 x\u00a0Mug\u202e\u0007\n", 100)).toBe("**Pay $5?**\n\n- 1 x Mug");
    expect(cleanMarkdown(`Card ${CARD_NUMBER}`, 100)).toBe("Card [removed]");
  });

  it.each([["nothing visible", "\u200b \n"], ["more than fits", "a".repeat(101)]])("gives up on %s instead of cutting it", (_name, text) => {
    expect(cleanMarkdown(text, 100)).toBeNull();
  });
});
