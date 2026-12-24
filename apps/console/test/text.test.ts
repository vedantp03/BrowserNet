import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ExternalLink } from "../components/external-link.tsx";
import { formatCountdown, formatDuration, formatRate, timesIn, zoneFrom } from "../lib/format.ts";
import { plainText, safeLink } from "../lib/text.ts";

describe("plainText", () => {
  it("keeps ordinary text, accents and emoji sequences", () => {
    expect(plainText("Café crème, 2 × 250 g")).toBe("Café crème, 2 × 250 g");
    expect(plainText("\u{1f469}\u200d\u{1f373} apron")).toBe("\u{1f469}\u200d\u{1f373} apron");
    expect(plainText("Made with \u2764\ufe0f")).toBe("Made with \u2764\ufe0f");
  });

  it("removes characters that hide or reorder text", () => {
    expect(plainText("Total \u202e00.1$\u202c")).toBe("Total 00.1$");
    expect(plainText("a\u200bb\u0000c\u001b[31md\ufeff")).toBe("abc[31md");
    expect(plainText(`Final sale${"\u2800".repeat(80)}Paid\u3164`)).toBe("Final sale Paid");
  });

  it("puts everything on one line and caps the length", () => {
    expect(plainText(" one\n\n\ttwo ")).toBe("one two");
    expect(plainText("x".repeat(20), 10)).toBe(`${"x".repeat(9)}…`);
    expect(Array.from(plainText("\u{1f600}".repeat(20), 10))).toHaveLength(10);
  });
});

describe("safeLink", () => {
  it("accepts web addresses and reports the real host", () => {
    expect(safeLink("https://shop.example/orders/1")).toEqual({ href: "https://shop.example/orders/1", host: "shop.example" });
    expect(safeLink("http://localhost:4300/orders/1")?.host).toBe("localhost:4300");
  });

  it("shows a lookalike name in its encoded form", () => {
    expect(safeLink("https://\u0430pple.com/")?.host).toMatch(/^xn--/);
  });

  it.each(["javascript:alert(1)", "JAVASCRIPT:alert(1)", "data:text/html,x", "file:///etc/passwd", "https://shop.example@evil.example/", "/orders/1", "", null, undefined])(
    "refuses %s",
    (url) => expect(safeLink(url)).toBeNull(),
  );
});

describe("ExternalLink", () => {
  const render = (url: string) => renderToStaticMarkup(createElement(ExternalLink, { url, children: "Open" }));

  it("isolates the new tab and names the host", () => {
    const html = render("https://shop.example/a?b=1&c=2");
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain("shop.example</span>");
  });

  it("renders no link for a script address, and does not repeat it", () => {
    const html = render("javascript:alert(document.domain)");
    expect(html).not.toContain("<a");
    expect(html).not.toContain("alert");
  });
});

describe("numbers in words", () => {
  it("counts down without rounding up", () => {
    expect(formatCountdown(581_999)).toBe("9:41");
    expect(formatCountdown(3_725_000)).toBe("1:02:05");
    expect(formatCountdown(999)).toBe("0:00");
    expect(formatCountdown(-5)).toBe("0:00");
  });

  it("says when there is no data instead of 0%", () => {
    expect(formatRate(null)).toBe("No data yet");
    expect(formatRate(0)).toBe("0%");
    expect(formatRate(1)).toBe("100%");
    expect(formatRate(29 / 34)).toBe("85.3%");
  });

  it("never rounds an imperfect rate to a perfect one", () => {
    expect(formatRate(0.9999)).toBe("over 99.9%");
    expect(formatRate(0.0001)).toBe("under 0.1%");
  });

  it("describes durations", () => {
    expect(formatDuration(400)).toBe("under 1 second");
    expect(formatDuration(1_000)).toBe("1 second");
    expect(formatDuration(23_400)).toBe("23 seconds");
    expect(formatDuration(59_600)).toBe("1 min");
    expect(formatDuration(125_000)).toBe("2 min 5 s");
    expect(formatDuration(3_900_000)).toBe("1 h 5 min");
  });
});

describe("times", () => {
  const AT = "2026-12-24T04:05:09.000Z";

  it("are the ones on the reader's own clock, with the day that goes with them", () => {
    const [york, delhi] = [timesIn(zoneFrom("America/New_York", true)), timesIn(zoneFrom("Asia/Kolkata", true))];
    expect([york.dayTime(AT), york.day(AT), york.clock(AT)]).toEqual(["Dec 23, 11:05 PM", "Wednesday, December 23", "11:05:09 PM"]);
    expect([delhi.dayTime(AT), delhi.day(AT)]).toEqual(["Dec 24, 9:35 AM", "Thursday, December 24"]);
  });

  it("say which zone they are in while the server can only guess", () => {
    expect(timesIn({ name: "UTC", isGuess: true }).dayTime(AT)).toBe("Dec 24, 4:05 AM UTC");
    expect(zoneFrom(undefined, true).isGuess).toBe(true);
    expect(zoneFrom(undefined, false).isGuess).toBe(false);
  });

  it("do not trust what a browser calls a time zone", () => {
    for (const cookie of ["", "Mars/Olympus", "America/New_York; x", "x".repeat(10_000)]) expect(zoneFrom(cookie, true)).toEqual(zoneFrom(undefined, true));
  });
});
