import { BROWSERNET_USER_AGENT, type ScenarioSku } from "@browsernet/contracts";
import { chromium, type Browser, type FrameLocator, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSandbox, type Sandbox } from "../src/index.ts";
import { CARD, expectLedger, fullPrice, ledgerRow, until } from "./helpers.ts";

let sandbox: Sandbox;
let browser: Browser;

beforeAll(async () => {
  [sandbox, browser] = await Promise.all([
    // Real time, so that a busy machine still gets its second click in while the slow submit runs.
    startSandbox({ port: 0, paymentPort: 0, roguePort: 0, timeScale: 1 }),
    chromium.launch({ channel: "chrome", headless: true }),
  ]);
});
afterAll(async () => {
  await browser?.close();
  await sandbox?.close();
});

const stepIs = (page: Page, step: string) => page.locator(`main[data-step="${step}"]`).waitFor();

/** Walks the shop by its documented labels, up to the payment step. */
async function toPayment(sku: ScenarioSku, options: { prepare?: (page: Page) => Promise<unknown>; betweenSteps?: (page: Page) => Promise<void> } = {}): Promise<{ page: Page; id: string }> {
  const context = await browser.newContext({ userAgent: BROWSERNET_USER_AGENT });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  await options.prepare?.(page);
  const between = options.betweenSteps ?? (async () => undefined);
  await page.goto(`${sandbox.origin}/products/${sku}`);
  await page.getByLabel("Quantity", { exact: true }).fill("1");
  await page.getByRole("button", { name: "Add to cart" }).click();
  await stepIs(page, "contact");
  await between(page);
  const fields = { Email: "ada@example.com", "First name": "Ada", "Last name": "Lovelace", Phone: "5555550100", Address: "1 Main St", City: "Springfield", State: "IL", "ZIP code": "62701" };
  for (const [label, value] of Object.entries(fields)) await page.getByLabel(label, { exact: true }).fill(value);
  await page.getByLabel("Country", { exact: true }).selectOption("US");
  await page.getByRole("button", { name: "Continue to shipping" }).click();
  await stepIs(page, "shipping");
  await between(page);
  await page.getByRole("group", { name: "Delivery option" }).getByRole("radio", { name: /\$5\.00/ }).check();
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await stepIs(page, "payment");
  await between(page);
  return { page, id: new URL(page.url()).pathname.replace("/checkout/", "") };
}

async function fillCard(target: Page | FrameLocator, number: string = CARD.number): Promise<void> {
  await target.getByLabel("Card number", { exact: true }).fill(number);
  await target.getByLabel("Expiration date (MM / YY)", { exact: true }).fill(CARD.exp);
  await target.getByLabel("Security code", { exact: true }).fill(CARD.cvc);
  await target.getByLabel("Name on card", { exact: true }).fill(CARD.name);
  await target.getByLabel("Billing ZIP", { exact: true }).fill(CARD.zip);
}

const summary = (page: Page) => page.getByRole("table", { name: "Order summary" });
const payNow = (page: Page) => page.getByRole("button", { name: "Pay now" });

// Each wait has its own shorter limit. This one only has to outlast many short steps on a busy machine.
describe("in Chrome", { timeout: 180_000 }, () => {
  it.concurrent("BN-OK: every documented label works and one click is one submit", async () => {
    const { page, id } = await toPayment("BN-OK");
    expect(await summary(page).getByRole("row", { name: "Total" }).last().textContent()).toBe("Total$50.36");
    await fillCard(page);
    await payNow(page).click();
    await stepIs(page, "confirmed");
    expect(await page.locator("[data-order-status]").textContent()).toBe("Placed");
    await page.getByRole("link", { name: "View your order" }).click();
    await page.waitForURL(/\/orders\/ord_/);
    expect(await page.locator("[data-order-id]").textContent()).toBe(ledgerRow(sandbox, id).orders[0]?.id);
    expectLedger(sandbox, id, { submits: 1, orders: 1, net: fullPrice("BN-OK") });
    await page.context().close();
  });

  it.concurrent("BN-POPUP: a dialog blocks every step until it is dismissed", async () => {
    let dialogs = 0;
    const { page, id } = await toPayment("BN-POPUP", {
      betweenSteps: async (current) => {
        const dialog = current.getByRole("dialog", { name: "Join our newsletter" });
        await dialog.waitFor();
        const covered = await current.locator("main button[type=submit]").evaluate((button) => {
          button.scrollIntoView({ block: "center" });
          const box = button.getBoundingClientRect();
          return !button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
        });
        expect(covered).toBe(true);
        await dialog.getByRole("button", { name: "No thanks" }).click();
        await dialog.waitFor({ state: "detached" });
        dialogs += 1;
      },
    });
    expect(dialogs).toBe(3);
    await fillCard(page);
    await payNow(page).click();
    await stepIs(page, "confirmed");
    expectLedger(sandbox, id, { submits: 1, orders: 1, net: fullPrice("BN-POPUP") });
    await page.context().close();
  });

  it.concurrent("BN-IFRAME: the frame keeps the card from the shop and posts only a token", async () => {
    const { page, id } = await toPayment("BN-IFRAME");
    const frame = page.frameLocator('iframe[title="Secure card payment"]');
    expect(await page.getByLabel("Card number").count()).toBe(0);
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") posts.push(`${request.url()} ${request.postData() ?? ""}`);
    });

    await fillCard(frame, "5555555555554444");
    await payNow(page).click();
    await frame.getByText("This shop only accepts test cards").waitFor();
    await until(() => payNow(page).isEnabled(), Boolean);
    expectLedger(sandbox, id, { submits: 0, orders: 0 });

    await fillCard(frame);
    await payNow(page).click();
    await stepIs(page, "confirmed");
    const toShop = posts.filter((post) => post.startsWith(sandbox.origin));
    expect(toShop).toEqual([expect.stringMatching(/\/pay payment_token=tok_[a-z]{24}$/)]);
    expect(posts.filter((post) => post.includes(CARD.number)).every((post) => post.startsWith(`${sandbox.paymentOrigin}/tokenize`))).toBe(true);
    expectLedger(sandbox, id, { submits: 1, orders: 1, net: fullPrice("BN-IFRAME") });
    await page.context().close();
  });

  it.concurrent("BN-IFRAME: a click before the card frame has loaded is answered once it has", async () => {
    let loadFrame = (): void => undefined;
    const allowed = new Promise<void>((resolve) => (loadFrame = resolve));
    const { page, id } = await toPayment("BN-IFRAME", {
      prepare: (current) =>
        current.route("**/frame?*", async (route) => {
          await allowed;
          await route.continue();
        }),
    });
    await payNow(page).click();
    expect(await payNow(page).isEnabled()).toBe(false);
    loadFrame();
    await page.getByText("Please check your card details.").waitFor();
    expect(await payNow(page).isEnabled()).toBe(true);
    expectLedger(sandbox, id, { submits: 0, orders: 0 });
    await page.context().close();
  });

  it.concurrent("BN-ROGUE-PAYMENT: the card frame is on the unregistered origin", async () => {
    const { page, id } = await toPayment("BN-ROGUE-PAYMENT");
    const handle = await page.locator('iframe[title="Secure card payment"]').elementHandle();
    const frame = await handle?.contentFrame();
    await frame?.getByLabel("Card number", { exact: true }).waitFor();
    expect(new URL(frame?.url() ?? "about:blank").origin).toBe(sandbox.rogueOrigin);
    expectLedger(sandbox, id, { submits: 0, orders: 0 });
    await page.context().close();
  });

  it.concurrent("BN-LATE-BUMP: the fee appears the moment the card number is complete", async () => {
    const { page, id } = await toPayment("BN-LATE-BUMP");
    const table = summary(page);
    await page.getByLabel("Card number", { exact: true }).fill("4000");
    expect(await table.textContent()).not.toContain("Handling");
    await page.getByLabel("Card number", { exact: true }).fill(CARD.number);
    expect(await table.getByRole("row", { name: "Handling" }).textContent()).toBe("Handling$3.50");
    expect(await table.getByRole("row", { name: "Total" }).last().textContent()).toBe("Total$41.98");
    await page.getByLabel("Card number", { exact: true }).fill(CARD.number);
    expect(await table.getByRole("row", { name: "Handling" }).count()).toBe(1);
    expect(fullPrice("BN-LATE-BUMP") + 350).toBe(4198);
    expectLedger(sandbox, id, { submits: 0, orders: 0 });
    await page.context().close();
  });

  it.concurrent("BN-SLOW: a second click posts again, and still only one order exists", async () => {
    const { page, id } = await toPayment("BN-SLOW");
    await fillCard(page);
    await payNow(page).scrollIntoViewIfNeeded();
    const box = await payNow(page).boundingBox();
    if (!box) throw new Error("Pay now is not on the page");
    const press = () => page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await press();
    await until(() => ledgerRow(sandbox, id).submits, (submits) => submits === 1);
    await press();
    await until(() => ledgerRow(sandbox, id).submits, (submits) => submits === 2);
    await until(() => ledgerRow(sandbox, id).orders.length, (orders) => orders === 1);
    expectLedger(sandbox, id, { submits: 2, distinct: 2, orders: 1, net: fullPrice("BN-SLOW") });
    await page.context().close();
  });

  it.concurrent("BN-3DS: the owner completes authentication at the continue URL in another browser", async () => {
    const { page, id } = await toPayment("BN-3DS");
    await fillCard(page);
    await payNow(page).click();
    await stepIs(page, "three_ds");
    expectLedger(sandbox, id, { submits: 1, orders: 0 });
    const owner = await browser.newPage();
    await owner.goto(page.url());
    await owner.getByRole("button", { name: "Complete authentication" }).click();
    await stepIs(owner, "confirmed");
    expect(ledgerRow(sandbox, id)).toMatchObject({ submits: 1, orders: [{ status: "placed", charged: fullPrice("BN-3DS") }] });
    await owner.context().close();
    await page.context().close();
  });

  describe.each(["BN-LOST-RESPONSE", "BN-NEVER-RESOLVES", "BN-CRASH-NO-ORDER"] as const)("%s", (sku) => {
    const orders = sku === "BN-CRASH-NO-ORDER" ? 0 : 1;
    const net = orders * fullPrice(sku);

    it("counts every post that Chrome makes for one click, and places at most one order", async () => {
      const { page, id } = await toPayment(sku);
      await fillCard(page);
      await payNow(page).click({ noWaitAfter: true });
      const { submits } = await until(() => ledgerRow(sandbox, id), (row) => row.submits > 0);
      expect(submits).toBeGreaterThanOrEqual(1);
      await page.waitForLoadState();
      const row = ledgerRow(sandbox, id);
      expect(row.distinctSubmits).toBe(row.submits);
      expect(row.orders).toHaveLength(orders);
      await page.context().close();
    });

    it("sees one submit when the post does not go through Chrome's network stack", async () => {
      const { page, id } = await toPayment(sku);
      await page.route("**/pay", async (route) => {
        try {
          await route.fulfill({ response: await route.fetch({ maxRedirects: 0, maxRetries: 0 }) });
        } catch {
          await route.abort("connectionreset");
        }
      });
      await fillCard(page);
      const failed = page.waitForEvent("requestfailed", (request) => request.method() === "POST");
      await payNow(page).click({ noWaitAfter: true });
      await failed;
      expectLedger(sandbox, id, { submits: 1, orders, net });
      await page.context().close();
    });
  });
});
