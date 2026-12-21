/**
 * Drives the built console in the installed Chrome against the fake API. Run `next build` first, then
 * `npm run check:browser`. Screenshots go to /tmp/browsernet-console. Exits non-zero if a check fails.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { startFakeApi } from "./fake-api.ts";

const CONSOLE_DIR = fileURLToPath(new URL("..", import.meta.url));
const NEXT_BIN = fileURLToPath(new URL("../../../node_modules/next/dist/bin/next", import.meta.url));
const SHOTS = "/tmp/browsernet-console";
const TOKEN = "owner_7hK2vQ9xT4mZ8pL1_must_never_reach_a_browser";

let failures = 0;
function check(name: string, passed: boolean, detail = ""): void {
  if (!passed) failures += 1;
  process.stdout.write(`${passed ? "ok  " : "FAIL"} ${name}${passed || detail === "" ? "" : `: ${detail}`}\n`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => (address !== null && typeof address !== "string" ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

interface RunningConsole {
  origin: string;
  port: number;
  log(): string;
  stop(): Promise<void>;
}

async function startConsole(env: Record<string, string>, cwd = CONSOLE_DIR): Promise<RunningConsole> {
  const port = await freePort();
  const { BROWSERNET_API_URL: _url, BROWSERNET_OWNER_TOKEN: _token, ...rest } = process.env;
  const child: ChildProcess = spawn(process.execPath, [NEXT_BIN, "start", CONSOLE_DIR, "-H", "127.0.0.1", "-p", String(port)], {
    cwd,
    env: { ...rest, NEXT_TELEMETRY_DISABLED: "1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const origin = `http://localhost:${port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`console did not start:\n${output}`);
    const up = await fetch(`${origin}/icon.svg`).then((response) => response.ok, () => false);
    if (up) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return {
    origin,
    port,
    log: () => output,
    stop: async () => {
      child.kill("SIGTERM");
      await exited;
    },
  };
}

/** Node's fetch will not send a false Host header, so this uses the plain HTTP client. */
function rawRequest(port: number, options: { method?: string; path?: string; headers: Record<string, string> }): Promise<{ status: number; headers: NodeJS.Dict<string | string[]>; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, method: options.method ?? "GET", path: options.path ?? "/", headers: options.headers }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += String(chunk)));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
    });
    request.once("error", reject);
    request.end();
  });
}

const leaks: string[] = [];
const problems: string[] = [];
let responsesRead = 0;

/** Reads every response the browser gets, headers included, and looks for the owner token. */
function watch(context: BrowserContext): void {
  context.on("response", async (response) => {
    const headers = JSON.stringify(await response.allHeaders().catch(() => ({})));
    const body = await response.text().catch(() => "");
    responsesRead += 1;
    if (`${headers}${body}`.includes(TOKEN)) leaks.push(response.url());
  });
  context.on("console", (message) => {
    if (message.type() === "error" || message.text().includes("Content Security Policy")) problems.push(`${message.page()?.url()}: ${message.text()}`);
  });
  context.on("weberror", (error) => problems.push(`uncaught: ${error.error().message}`));
}

/** WCAG contrast of every visible text node against the nearest solid background. */
async function lowContrast(page: Page): Promise<string[]> {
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

const VIEWS = [
  { name: "desktop-light", width: 1280, height: 900, colorScheme: "light" },
  { name: "desktop-dark", width: 1280, height: 900, colorScheme: "dark" },
  { name: "mobile-light", width: 375, height: 812, colorScheme: "light" },
  { name: "mobile-dark", width: 375, height: 812, colorScheme: "dark" },
] as const;

/** One image per page with all four views side by side, so that a person can review them quickly. */
async function contactSheet(browser: Browser, name: string): Promise<void> {
  const images = await Promise.all(VIEWS.map(async (view) => (await readFile(join(SHOTS, `${name}.${view.name}.png`))).toString("base64")));
  const page = await browser.newPage({ viewport: { width: 1800, height: 900 } });
  const cells = images.map((data, index) => `<img style="width:${index < 2 ? 600 : 270}px" src="data:image/png;base64,${data}">`).join("");
  await page.setContent(`<body style="margin:10px;background:#888;display:flex;gap:12px;align-items:flex-start">${cells}</body>`);
  await page.screenshot({ path: join(SHOTS, `sheet.${name}.png`), fullPage: true });
  await page.close();
}

async function capture(browser: Browser, origin: string, pages: Record<string, string>): Promise<void> {
  for (const view of VIEWS) {
    const context = await browser.newContext({ viewport: { width: view.width, height: view.height }, colorScheme: view.colorScheme, deviceScaleFactor: view.width < 500 ? 2 : 1 });
    watch(context);
    const page = await context.newPage();
    for (const [name, path] of Object.entries(pages)) {
      await page.goto(`${origin}${path}`, { waitUntil: "load" });
      await page.screenshot({ path: join(SHOTS, `${name}.${view.name}.png`), fullPage: true });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (overflow > 0) check(`${name} fits in ${view.name}`, false, `${overflow}px too wide`);
      const contrast = await lowContrast(page);
      if (contrast.length > 0) check(`${name} contrast in ${view.name}`, false, contrast.join("; "));
    }
    await context.close();
  }
  for (const name of Object.keys(pages)) await contactSheet(browser, name);
  check(`captured ${Object.keys(pages).join(", ")}`, true);
}

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

await mkdir(SHOTS, { recursive: true });
const api = await startFakeApi({ token: TOKEN });
const elsewhere = await mkdtemp(join(tmpdir(), "browsernet-console-"));
const consoles: RunningConsole[] = [];
let browser: Browser | undefined;

try {
  const app = await startConsole({ BROWSERNET_API_URL: api.url, BROWSERNET_OWNER_TOKEN: TOKEN });
  consoles.push(app);
  // Started where no repo root is above it, so there is no credentials file to fall back to.
  const bare = await startConsole({}, elsewhere);
  consoles.push(bare);
  browser = await chromium.launch({ channel: "chrome", headless: true });

  // Request rules, checked without a browser.
  const home = await rawRequest(app.port, { headers: { host: `localhost:${app.port}` } });
  check("home answers 200", home.status === 200, String(home.status));
  const policy = String(home.headers["content-security-policy"]);
  check("CSP has a nonce and no unsafe source", /'nonce-[^']+'/.test(policy) && !policy.includes("unsafe") && policy.includes("frame-ancestors 'none'"), policy);
  check("X-Frame-Options is DENY", home.headers["x-frame-options"] === "DENY");
  check("Referrer-Policy is no-referrer", home.headers["referrer-policy"] === "no-referrer");
  const rebound = await rawRequest(app.port, { headers: { host: `evil.example:${app.port}` } });
  check("another Host is refused", rebound.status === 421 && !rebound.body.includes("Sandbox"), String(rebound.status));
  const reboundLive = await rawRequest(app.port, { path: "/live", headers: { host: "evil.example" } });
  check("another Host is refused at /live", reboundLive.status === 421);
  for (const [name, origin] of [["another site", "https://evil.example"], ["another local port", "http://localhost:3000"], ["an opaque origin", "null"], ["no origin", undefined]] as const) {
    const crossSite = await rawRequest(app.port, { method: "POST", path: "/purchases/pur_waiting", headers: { host: `localhost:${app.port}`, "next-action": "00", ...(origin && { origin }) } });
    check(`a POST from ${name} is refused`, crossSite.status === 403, String(crossSite.status));
  }
  check("no decision reached the API", !api.requests.some((request) => request.method === "POST"));

  await capture(browser, app.origin, {
    home: "/",
    waiting: "/purchases/pur_waiting",
    multi: "/purchases/pur_multi",
    hostile: "/purchases/pur_hostile",
    draft: "/purchases/pur_draft",
    wallet: "/purchases/pur_wallet",
    submitted: "/purchases/pur_submitted",
    unknown: "/purchases/pur_unknown",
    threeds: "/purchases/pur_3ds",
    confirmed: "/purchases/pur_confirmed",
    mismatch: "/purchases/pur_mismatch",
    shipped: "/purchases/pur_shipped",
    cancelled: "/purchases/pur_cancelled",
    unrefunded: "/purchases/pur_unrefunded",
    abandoned: "/purchases/pur_abandoned",
    failed: "/purchases/pur_failed_TOTAL_MISMATCH",
    outofstock: "/purchases/pur_failed_OUT_OF_STOCK",
    metrics: "/metrics",
    notfound: "/purchases/pur_missing",
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  watch(context);
  const page = await context.newPage();

  // Every other fixture renders its own sentence and nothing breaks.
  for (const purchase of api.fixtures.purchases) {
    const response = await page.goto(`${app.origin}/purchases/${purchase.id}`);
    if (response?.status() !== 200) check(`${purchase.id} renders`, false, String(response?.status()));
  }
  check(`all ${api.fixtures.purchases.length} fixtures render`, true);

  await page.goto(`${app.origin}/purchases/pur_hostile`);
  const hostile = await page.evaluate(() => ({
    ran: "pwned" in window,
    injected: document.querySelectorAll("dd img, dd script, dd i, dd b").length,
    odd: [...document.querySelectorAll("a")].filter((a) => !/^https?:$/.test(a.protocol)).length,
    bidi: /[\u202a-\u202e]/.test(document.body.innerText),
  }));
  check("hostile text stays text", !hostile.ran && hostile.injected === 0 && hostile.odd === 0 && !hostile.bidi, JSON.stringify(hostile));

  await page.goto(`${app.origin}/purchases/pur_wallet`);
  const external = page.locator("a.external").first();
  check("external links are isolated and show the host", (await external.getAttribute("rel")) === "noopener noreferrer" && (await external.innerText()).includes("app.link.com"));

  // Time runs out while the page is open.
  const later = await browser.newContext();
  const waiting = await later.newPage();
  await waiting.clock.install();
  await waiting.goto(`${app.origin}/purchases/pur_waiting`);
  await waiting.getByRole("button", { name: "Approve $50.36" }).waitFor();
  await waiting.clock.fastForward("15:00");
  await waiting.getByText("This quote has expired, so it can no longer be approved.").waitFor();
  check("an expired quote cannot be approved", (await waiting.getByRole("button", { name: /^Approve/ }).count()) === 0 && (await waiting.getByRole("button", { name: "Decline" }).count()) === 1);
  await waiting.screenshot({ path: join(SHOTS, "expired.desktop-light.png"), fullPage: true });
  await later.close();

  // Approve with the keyboard, then follow the purchase to the end without a reload.
  const posts = () => api.requests.filter((request) => request.method === "POST");
  const shownHash = api.find("pur_waiting").quoteHash;
  await page.goto(`${app.origin}/purchases/pur_waiting`);
  await page.evaluate(() => Object.assign(window, { sameDocument: true }));
  const approve = page.getByRole("button", { name: "Approve $50.36", exact: true });
  for (let i = 0; i < 30 && !(await approve.evaluate((button) => button === document.activeElement)); i += 1) await page.keyboard.press("Tab");
  await page.screenshot({ path: join(SHOTS, "focus.desktop-light.png"), fullPage: true });
  await page.keyboard.press("Enter");
  await page.getByText("Approve this payment in your wallet.").waitFor();
  check("approve sent once, with the hash that was shown", posts().length === 1 && posts()[0]?.body === JSON.stringify({ quoteHash: shownHash }), JSON.stringify(posts()));
  check("focus moves to the status", await page.evaluate(() => document.activeElement?.id === "purchase-status"));
  api.move("pur_waiting", "submitted", { walletApprovalUrl: null, submittedAt: new Date().toISOString() });
  await page.getByText("Payment submitted", { exact: true }).waitFor();
  const placed = api.find("pur_confirmed").order;
  api.move("pur_waiting", "confirmed", { order: placed });
  await page.getByRole("heading", { name: "Order placed for $50.36" }).waitFor();
  check("the page followed along without a reload", await page.evaluate(() => "sameDocument" in window));

  let polls = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/live") polls += 1;
  });
  await page.waitForTimeout(5_000);
  check("polling all but stops once settled", polls === 0, `${polls} polls`);

  // The quote changes between display and click, and the page has not noticed yet.
  await page.route("**/live*", (route) => route.abort());
  await page.goto(`${app.origin}/purchases/pur_multi`);
  const before = posts().length;
  const oldHash = api.find("pur_multi").quoteHash;
  api.requote("pur_multi");
  await page.getByRole("button", { name: /^Approve \$/ }).click();
  await page.getByText("The quote changed.").waitFor();
  check("QUOTE_CHANGED sends only the old hash", posts().length === before + 1 && posts().at(-1)?.body === JSON.stringify({ quoteHash: oldHash }));
  check("approve is gone until the new quote is read", (await page.getByRole("button", { name: /^Approve/ }).count()) === 0);
  await page.screenshot({ path: join(SHOTS, "quote-changed.desktop-light.png"), fullPage: true });
  await page.getByRole("button", { name: "I have read the new quote" }).click();
  await page.getByRole("button", { name: /^Approve \$/ }).click();
  await page.getByText("Approve this payment in your wallet.").waitFor();
  check("the second approval carries the new hash", posts().at(-1)?.body === JSON.stringify({ quoteHash: api.find("pur_multi").approval?.quoteHash }) && api.find("pur_multi").approval?.quoteHash !== oldHash);
  await page.unroute("**/live*");

  // The quote changes while the page is open. The refresh must not swap the amount under the button.
  await page.goto(`${app.origin}/purchases/pur_hostile`);
  api.requote("pur_hostile");
  await page.getByText("The quote changed.").waitFor();
  check("a refresh also disarms approve", (await page.getByRole("button", { name: /^Approve/ }).count()) === 0);
  await page.getByRole("button", { name: "Decline" }).click();
  await page.getByRole("heading", { name: "Nothing was bought" }).waitFor();
  check("decline works", api.find("pur_hostile").state === "abandoned");

  // Losing the API while a page is open, then at load.
  await page.goto(`${app.origin}/purchases/pur_submitted`);
  api.mode = "down";
  await page.getByText("so this page may be out of date").waitFor({ timeout: 20_000 });
  await page.screenshot({ path: join(SHOTS, "lost.desktop-light.png"), fullPage: true });
  api.mode = "normal";
  await page.getByText("so this page may be out of date").waitFor({ state: "detached", timeout: 20_000 });
  check("the page says when it lost the API, and recovers", true);

  api.mode = "empty";
  await capture(browser, app.origin, { empty: "/", metricsempty: "/metrics" });
  api.mode = "down";
  await capture(browser, app.origin, { apidown: "/" });
  api.mode = "garbage";
  await page.goto(app.origin);
  check("an unknown answer is not shown", await page.getByText("an answer this console does not know").isVisible());
  api.mode = "normal";
  await capture(browser, bare.origin, { notoken: "/" });
  check("a missing token has its own page", (await rawRequest(bare.port, { headers: { host: `localhost:${bare.port}` } })).body.includes("The console has no owner token"));

  await context.close();

  // The token, everywhere it must not be.
  check(`token absent from all ${responsesRead} responses`, leaks.length === 0, leaks.join(", "));
  const built = await filesUnder(join(CONSOLE_DIR, ".next"));
  const holding: string[] = [];
  for (const file of built) if ((await readFile(file)).includes(TOKEN)) holding.push(file);
  check(`token absent from all ${built.length} built files`, holding.length === 0, holding.join(", "));
  const scripts = built.filter((file) => file.includes("/.next/static/"));
  const naming: string[] = [];
  for (const file of scripts) if (/BROWSERNET_OWNER_TOKEN|credentials\.json|Bearer /.test(await readFile(file, "utf8"))) naming.push(file);
  check(`no server code in ${scripts.length} browser files`, scripts.length > 0 && naming.length === 0, naming.join(", "));
  check("token absent from the console's log", !consoles.some((running) => running.log().includes(TOKEN)));

  // Chrome reports a failed request as a console error. Only the ones this script caused are expected.
  const unexpected = problems.filter((problem) => !/Failed to load resource: (?:the server responded with a status of (?:503|404)|net::ERR_FAILED)/.test(problem));
  check("no script errors and no CSP violations", unexpected.length === 0, unexpected.slice(0, 5).join(" | "));
} finally {
  await browser?.close();
  await Promise.all(consoles.map((running) => running.stop()));
  await api.close();
  await rm(elsewhere, { recursive: true, force: true });
}

process.stdout.write(failures === 0 ? "\nAll checks passed.\n" : `\n${failures} failed.\n`);
process.exitCode = failures === 0 ? 0 : 1;
