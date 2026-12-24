import type { Page } from "playwright";

/** WCAG contrast of every visible text node against the nearest solid background. */
export async function lowContrast(page: Page): Promise<string[]> {
  // tsx compiles with keepNames, which calls this helper inside functions sent to the page.
  await page.evaluate("globalThis.__name = (value) => value");
  return page.evaluate(() => {
    const parse = (color: string) => (color.match(/[\d.]+/g) ?? []).map(Number);
    const luminance = ([r = 0, g = 0, b = 0]: number[]) => {
      const [lr = 0, lg = 0, lb = 0] = [r, g, b].map((value) => {
        const c = value / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
    };
    const background = (start: Element | null): number[] => {
      for (let element = start; element; element = element.parentElement) {
        const color = parse(getComputedStyle(element).backgroundColor);
        if (color.length >= 3 && color[3] !== 0) return color;
      }
      return [255, 255, 255];
    };
    const found: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const element = walker.currentNode.parentElement;
      const text = walker.currentNode.textContent?.trim();
      if (!element || !text || !element.checkVisibility() || element.closest("script, noscript, .visually-hidden, .skip, :disabled")) continue;
      const a = luminance(parse(getComputedStyle(element).color));
      const b = luminance(background(element));
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      if (ratio < 4.5) found.push(`${ratio.toFixed(2)} "${text.slice(0, 40)}"`);
    }
    return found;
  });
}

/** The narrowest phones, and a page that somebody has zoomed in on. */
export const NARROW = 320;

/** What sticks out on the right, for the report. */
export const tooWide = (page: Page): Promise<string | null> =>
  page.evaluate(() => {
    const { scrollWidth, clientWidth } = document.documentElement;
    if (scrollWidth <= clientWidth) return null;
    const wide = [...document.querySelectorAll("body *")].filter((element) => element.getBoundingClientRect().right > clientWidth + 0.5);
    return `${scrollWidth - clientWidth}px too wide: ${wide.slice(-3).map((element) => `<${element.tagName.toLowerCase()} class="${element.className}"> ${(element.textContent ?? "").slice(0, 40)}`).join(" | ")}`;
  });

/** What is hard to read or does not fit, in light and in dark, as it is and on a narrow phone. Leaves the page as it was. */
export async function looksWrong(page: Page): Promise<string[]> {
  const found: string[] = [];
  const size = page.viewportSize();
  const isDark = await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    // Buttons fade from one color to the other. One that is replaced meanwhile rejects, and one that gets hidden never ends.
    await page.evaluate(async () => void (await Promise.race([Promise.allSettled(document.getAnimations().map(({ finished }) => finished)), new Promise((resolve) => setTimeout(resolve, 2_000))])));
    found.push(...(await lowContrast(page)).map((text) => `${colorScheme}: ${text}`));
  }
  await page.emulateMedia({ colorScheme: isDark ? "dark" : "light" });
  for (const width of [size?.width ?? NARROW, NARROW]) {
    await page.setViewportSize({ width, height: size?.height ?? 800 });
    const wide = await tooWide(page);
    if (wide !== null) found.push(`${width}px: ${wide}`);
  }
  if (size !== null) await page.setViewportSize(size);
  return found;
}
