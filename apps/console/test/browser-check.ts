/**
 * Drives the built console in the installed Chrome against the fake API. Run `next build` first, then
 * `npm run check:browser`. Screenshots go to /tmp/browsernet-console. Exits non-zero if a check fails.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONSOLE_USER, consolePassword } from "@browsernet/contracts/console-key";
import { type Browser, type BrowserContext, type BrowserContextOptions, chromium, type Page } from "playwright";
import { writeConsoleOpener } from "../../api/src/open-console.ts";
import { type FakeApi, NEW_KEY, NO_PHONE, startFakeApi } from "./fake-api.ts";
import { PAY_URL, STORE_ACCOUNTS, TEXTS } from "./fixtures.ts";
import { lowContrast, NARROW, tooWide } from "./looks.ts";
import { freePort } from "./ports.ts";

const CONSOLE_DIR = fileURLToPath(new URL("..", import.meta.url));
const NEXT_BIN = fileURLToPath(new URL("../../../node_modules/next/dist/bin/next", import.meta.url));
const SHOTS = "/tmp/browsernet-console";
const TOKEN = "owner_7hK2vQ9xT4mZ8pL1_must_never_reach_a_browser";
const PASSWORD = consolePassword(TOKEN);
const AUTHORIZATION = `Basic ${Buffer.from(`${CONSOLE_USER}:${PASSWORD}`).toString("base64")}`;

/** A browser whose owner has typed the password. */
const signedIn = (browser: Browser, options: BrowserContextOptions = {}): Promise<BrowserContext> => browser.newContext({ ...options, httpCredentials: { username: CONSOLE_USER, password: PASSWORD } });

let failures = 0;
function check(name: string, passed: boolean, detail = ""): void {
  if (!passed) failures += 1;
  process.stdout.write(`${passed ? "ok  " : "FAIL"} ${name}${passed || detail === "" ? "" : `: ${detail}`}\n`);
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
    const up = await fetch(`${origin}/icon.svg`).then(({ status }) => status === 200 || status === 401, () => false);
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

const PICTURE = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="260"><rect width="200" height="260" fill="#fff"/><path d="M80 40h40v60q50 40 30 110q-10 30-50 30t-50-30q-20-70 30-110z" fill="#c9a37c"/></svg>';

/** Answers for the picture host, so that nothing leaves this computer. Reads every response, headers included, and looks for the owner token. */
async function watch(context: BrowserContext): Promise<void> {
  await context.route("https://cdn.shopify.com/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: PICTURE }));
  context.on("response", async (response) => {
    // The page on the owner's disk that opens the console has to hold the password.
    if (response.url().startsWith("file:")) return;
    const headers = JSON.stringify(await response.allHeaders().catch(() => ({})));
    const body = await response.text().catch(() => "");
    responsesRead += 1;
    if ([TOKEN, PASSWORD].some((secret) => `${headers}${body}`.includes(secret))) leaks.push(response.url());
  });
  context.on("console", (message) => {
    if (message.type() === "error" || message.text().includes("Content Security Policy")) problems.push(`${message.page()?.url()}: ${message.text()}`);
  });
  context.on("weberror", (error) => problems.push(`uncaught: ${error.error().message}`));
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

async function capture(browser: Browser, origin: string, pages: Record<string, string>, prepare?: (page: Page) => Promise<void>): Promise<void> {
  const all = Object.entries(pages);
  const size = Math.ceil(all.length / Math.min(3, all.length));
  const groups = Array.from({ length: Math.ceil(all.length / size) }, (_, index) => all.slice(index * size, (index + 1) * size));
  const one = async (view: (typeof VIEWS)[number], group: typeof all) => {
    const context = await signedIn(browser, { viewport: { width: view.width, height: view.height }, colorScheme: view.colorScheme, deviceScaleFactor: view.width < 500 ? 2 : 1 });
    await watch(context);
    const page = await context.newPage();
    for (const [name, path] of group) {
      await page.goto(`${origin}${path}`, { waitUntil: "load" });
      await prepare?.(page);
      await page.screenshot({ path: join(SHOTS, `${name}.${view.name}.png`), fullPage: true });
      const overflow = await tooWide(page);
      if (overflow !== null) check(`${name} fits in ${view.name}`, false, overflow);
      const contrast = await lowContrast(page);
      if (contrast.length > 0) check(`${name} contrast in ${view.name}`, false, contrast.join("; "));
      if (view.name !== "mobile-light") continue;
      await page.setViewportSize({ width: NARROW, height: view.height });
      const narrow = await tooWide(page);
      if (narrow !== null) check(`${name} fits in ${NARROW}px`, false, narrow);
      await page.setViewportSize({ width: view.width, height: view.height });
    }
    await context.close();
  };
  await Promise.all(VIEWS.flatMap((view) => groups.map((group) => one(view, group))));
  await Promise.all(Object.keys(pages).map((name) => contactSheet(browser, name)));
  check(`captured ${Object.keys(pages).join(", ")}`, true);
}

/** False when the browser's tab still says something else after a while. */
const titleBecomes = (page: Page, title: string): Promise<boolean> =>
  page.waitForFunction((wanted) => document.title === wanted, title, { timeout: 5_000 }).then(
    () => true,
    () => false,
  );

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

const elsewhere = await mkdtemp(join(tmpdir(), "browsernet-console-"));
const apis: FakeApi[] = [];
const consoles: RunningConsole[] = [];

interface World {
  api: FakeApi;
  app: RunningConsole;
}

/** Each part gets an API and a console of its own, so that they can run at the same time. */
async function openWorld(): Promise<World> {
  const api = await startFakeApi({ token: TOKEN });
  apis.push(api);
  const app = await startConsole({ BROWSERNET_API_URL: api.url, BROWSERNET_OWNER_TOKEN: TOKEN });
  consoles.push(app);
  return { api, app };
}

/** What the console refuses, checked without a browser. */
async function checkRules({ api, app }: World): Promise<void> {
  const host = `localhost:${app.port}`;
  const authorization = AUTHORIZATION;
  const home = await rawRequest(app.port, { headers: { host, authorization } });
  check("home answers 200", home.status === 200, String(home.status));
  const policy = String(home.headers["content-security-policy"]);
  check("CSP has a nonce and no unsafe source", /'nonce-[^']+'/.test(policy) && !policy.includes("unsafe") && policy.includes("frame-ancestors 'none'"), policy);
  check("X-Frame-Options is DENY", home.headers["x-frame-options"] === "DENY");
  check("Referrer-Policy tells other sites nothing", home.headers["referrer-policy"] === "same-origin");
  const rebound = await rawRequest(app.port, { headers: { host: `evil.example:${app.port}`, authorization } });
  check("another Host is refused", rebound.status === 421 && !rebound.body.includes("Sandbox"), String(rebound.status));
  const reboundLive = await rawRequest(app.port, { path: "/live", headers: { host: "evil.example", authorization } });
  check("another Host is refused at /live", reboundLive.status === 421);
  for (const [name, origin] of [["another site", "https://evil.example"], ["another local port", "http://localhost:3000"], ["an opaque origin", "null"], ["no origin", undefined]] as const) {
    const crossSite = await rawRequest(app.port, { method: "POST", path: "/purchases/pur_waiting", headers: { host, authorization, "next-action": "00", ...(origin && { origin }) } });
    check(`a POST from ${name} is refused`, crossSite.status === 403, String(crossSite.status));
  }
  // A program can write every header that a browser would send, except for the password.
  const forged = { host, origin: `http://${host}`, "sec-fetch-site": "same-origin", "next-action": "00" };
  for (const [method, path] of [["GET", "/"], ["GET", "/live"], ["GET", "/connect/cr_new"], ["GET", "/icon.svg"], ["POST", "/purchases/pur_waiting"], ["POST", "/connect/cr_new"]] as const) {
    const locked = await rawRequest(app.port, { method, path, headers: forged });
    check(`${method} ${path} needs the password`, locked.status === 401 && locked.body.includes("The console needs its password") && !locked.body.includes("Sandbox"), String(locked.status));
  }
  check("no decision reached the API", !api.requests.some((request) => request.method === "POST"));
}

async function takePictures(browser: Browser, { api, app }: World): Promise<void> {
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
    store: "/purchases/pur_store",
    topay: "/purchases/pur_topay",
    paid: "/purchases/pur_paid",
    noaddress: "/purchases/pur_noaddress",
    play: "/purchases/pur_play",
    played: "/purchases/pur_played",
    calledoff: "/purchases/pur_calledoff",
    maybe: "/purchases/pur_maybe",
    over: "/purchases/pur_over",
    which: "/purchases/pur_which",
    used: "/purchases/pur_used",
    connections: "/connections",
    connect: "/connect/cr_new",
    reconnect: "/connect/cr_local",
    connectsite: "/connect/cr_site",
    connectgone: "/connect/cr_gone",
    connectposing: "/connect/cr_posing",
    connecttexts: "/connect/cr_texts",
    metrics: "/metrics",
    notfound: "/purchases/pur_missing",
  });

  await capture(browser, app.origin, { setups: "/connections" }, async (page) => {
    await page.evaluate(() => {
      for (const setup of document.querySelectorAll("details")) {
        setup.removeAttribute("name");
        setup.open = true;
      }
    });
  });
  api.account = STORE_ACCOUNTS.connecting;
  await capture(browser, app.origin, { shopcode: "/connections" });
  api.account = { ...STORE_ACCOUNTS.connecting, signIn: { ...STORE_ACCOUNTS.connecting.signIn, code: null } };
  await capture(browser, app.origin, { shoplink: "/connections", textsnone: "/texts", shopopen: "/connections/shop" });
  api.texts = TEXTS;
  api.account = STORE_ACCOUNTS.expired;
  await capture(browser, app.origin, { shopexpired: "/connections", shopagain: "/connections/shop", homeexpired: "/", hold: "/purchases/pur_hold", texts: "/texts" });
  api.account = STORE_ACCOUNTS.connected;
  const phone = { owner: "+1 ... 0100", number: "+14155550199", problem: null };
  api.helpers = { ...api.helpers, chosen: "claude-code" };
  api.texts = { ...TEXTS, answeredBy: "Claude", phone: { ...phone, state: "connected" } };
  await capture(browser, app.origin, { textsphone: "/texts", shopdone: "/connections/shop" });
  api.texts = { ...api.texts, phone: { ...phone, state: "trouble", problem: "I cannot reach Photon. Check the internet connection." } };
  await capture(browser, app.origin, { textstrouble: "/texts" });
  api.texts = { ...api.texts, phone: { ...phone, state: "waiting" } };
  await capture(browser, app.origin, { textswaiting: "/texts" });
  api.texts = { ...api.texts, phone: null };
  const { info, helpers } = api;
  api.info = { ...info, canTextPhones: false };
  await capture(browser, app.origin, { textsnophoton: "/texts" });

  // Where people share a BrowserNet, their agents are somewhere else.
  const agent = { kind: "agent" as const, problem: null, canBeWoken: false, app: null, trouble: null };
  const available = [{ ...agent, id: "agt_a", name: "Codex, by text", isListening: true }, { ...agent, id: "agt_b", name: "Claude \u202e<b>with a name that goes on and on and on</b>", isListening: false }];
  api.info = { ...info, hasAccounts: true, stdio: null, mcpUrl: "https://browsernet.example/mcp" };
  api.helpers = { chosen: null, available };
  await capture(browser, app.origin, { answerrules: "/texts" });
  // Somebody who has just signed in, first without an agent, and then with one that cannot be woken yet.
  const { agents, account } = api;
  Object.assign(api, { mode: "empty", agents: [], account: STORE_ACCOUNTS.disconnected });
  await capture(browser, app.origin, { startnew: "/" });
  await capture(browser, app.origin, { startopen: "/" }, async (page) => {
    await page.evaluate(() => {
      for (const setup of document.querySelectorAll("details")) {
        setup.removeAttribute("name");
        setup.open = true;
      }
    });
  });
  Object.assign(api, { helpers: { chosen: "agt_c", available: [{ ...agent, id: "agt_c", name: "Claude", isListening: false, app: "claude" }] } });
  await capture(browser, app.origin, { startasleep: "/" });
  api.agents = agents;
  await setUpOnPhone(browser, { api, app });
  api.account = { ...STORE_ACCOUNTS.connected, deliverTo: null };
  await capture(browser, app.origin, { shopnoaddress: "/connections/shop" });
  api.helpers = { chosen: null, available: [] };
  await capture(browser, app.origin, { answernobody: "/texts" });
  Object.assign(api, { mode: "normal", agents, account });
  api.helpers = { chosen: "agt_a", available };
  await capture(browser, app.origin, { answeragent: "/texts", connecttakes: "/connect/cr_texts" }, (page) => page.evaluate(() => document.querySelectorAll("details").forEach((more) => (more.open = true))));
  api.helpers = { chosen: "agt_b", available };
  await capture(browser, app.origin, { answeraway: "/texts" });
  for (const app_ of ["claude", "chatgpt"] as const) {
    api.helpers = { chosen: "agt_c", available: [{ ...agent, id: "agt_c", name: app_ === "claude" ? "Claude" : "ChatGPT", isListening: false, app: app_ }] };
    await capture(browser, app.origin, { [`wake${app_}`]: "/texts" });
  }
  api.helpers = { chosen: "agt_c", available: [{ ...agent, id: "agt_c", name: "Claude", isListening: false, app: "claude", canBeWoken: true }] };
  await capture(browser, app.origin, { wokenclaude: "/texts", connectsecond: "/connect/cr_local" });
  for (const [app_, trouble] of [["claude", "refused"], ["claude", "limit"], ["chatgpt", "silent"]] as const) {
    api.helpers = { chosen: "agt_c", available: [{ ...agent, id: "agt_c", name: app_ === "claude" ? "Claude" : "ChatGPT", isListening: false, app: app_, canBeWoken: true, trouble }] };
    await capture(browser, app.origin, { [`${app_}${trouble}`]: "/texts" });
  }
  Object.assign(api, { info, helpers: { ...helpers, chosen: null } });
}

/** The start page with a finger: another choice, a mistake, and the end of it. */
async function setUpOnPhone(browser: Browser, { api, app }: Pick<World, "api" | "app">): Promise<void> {
  const asleep = api.helpers;
  const context = await signedIn(browser, { viewport: { width: 390, height: 660 }, hasTouch: true, isMobile: true });
  await watch(context);
  const page = await context.newPage();
  const { agents } = api;
  Object.assign(api, { helpers: { chosen: null, available: [] }, agents: [] });
  await page.goto(app.origin);
  await page.locator("summary", { hasText: "Claude" }).first().tap();
  await page.locator("summary", { hasText: "ChatGPT" }).tap();
  const isInView = await page.waitForFunction(() => {
    const open = document.querySelector("details[open] summary");
    return open?.textContent?.includes("ChatGPT") === true && open.getBoundingClientRect().top >= 0 && open.getBoundingClientRect().bottom <= innerHeight;
  }, undefined, { timeout: 3_000 }).then(() => true, () => false);
  check("another choice on a phone starts at its title, although the one above it has closed", isInView);
  Object.assign(api, { helpers: asleep, agents });
  await page.reload();
  const lists = await page.locator(".steps li > ul > li").evaluateAll((items) => items.map((item) => getComputedStyle(item, "::before").content));
  check("only the steps have numbers, not what is listed in one", lists.length > 0 && lists.every((content) => content === "none"), lists.join());
  await page.getByLabel("Token").fill(`sk-ant-oat01-${"x".repeat(40)}wrong`);
  await page.getByLabel("Link to the task").fill("https://claude.ai/code/routines/trig_01AbC");
  await page.getByRole("button", { name: "Try it and save" }).tap();
  await page.getByText("Claude did not let BrowserNet start its task.").waitFor();
  check("a refusal has the focus", await page.waitForFunction(() => document.activeElement?.textContent === "Claude did not let BrowserNet start its task.", undefined, { timeout: 3_000 }).then(() => true, () => false));
  await page.getByLabel("Token").fill(`sk-ant-oat01-${"x".repeat(40)}`);
  await page.getByRole("button", { name: "Try it and save" }).tap();
  check("what was saved is confirmed where the form was", await page.getByRole("status").getByText("It can shop for you, and answers when you text.").waitFor({ timeout: 5_000 }).then(() => true, () => false));
  await context.close();
  api.helpers = asleep;
}

async function useIt(browser: Browser, { api, app }: World): Promise<void> {
  // The first visit, as `npm start` makes it: a page on disk leads into the console, and nothing asks again.
  const first = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await watch(first);
  // Playwright gives up at the password prompt, where a person would see it.
  const prompted = await (await first.newPage()).goto(app.origin).then(
    () => false,
    (error: unknown) => String(error).includes("ERR_INVALID_AUTH_CREDENTIALS"),
  );
  check("a browser without the password is asked for it", prompted);
  const visitor = await first.newPage();
  const opener = join(elsewhere, "open-console.html");
  await writeConsoleOpener(opener, app.origin, TOKEN);
  check("the page with the password is for the owner only", ((await stat(opener)).mode & 0o777) === 0o600);
  await visitor.goto(`file://${opener}`);
  await visitor.getByRole("heading", { name: /waiting for you$/ }).waitFor();
  check("the password is out of the address", visitor.url() === `${app.origin}/` && !(await visitor.evaluate(() => document.baseURI)).includes("@"), visitor.url());
  const asksAgain = visitor.waitForResponse((response) => new URL(response.url()).pathname === "/live");
  check("the open page can still ask for news", (await asksAgain).status() === 200);
  await visitor.goto(`${app.origin}/connections`);
  check("the other pages open without asking", await visitor.getByRole("heading", { name: "Your agents" }).isVisible());
  await first.close();

  const locked = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const lockedPage = await locked.newPage();
  await lockedPage.setContent((await rawRequest(app.port, { headers: { host: `localhost:${app.port}` } })).body);
  await lockedPage.screenshot({ path: join(SHOTS, "locked.desktop-light.png"), fullPage: true });
  await locked.close();

  const context = await signedIn(browser, { viewport: { width: 1280, height: 900 } });
  await watch(context);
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
  const later = await signedIn(browser);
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

  await page.goto(`${app.origin}/purchases/pur_shipped`);
  const sheet = await page.locator("main").innerText();
  check("an order shows its number and when it should arrive", sheet.includes("SO-20402") && sheet.includes("Delivery estimate: Arrives Tue, Jan 5") && !sheet.includes("does not have its number"));

  // A real store, where the owner pays.
  await page.goto(`${app.origin}/purchases/pur_store`);
  const picture = page.locator("img.product-image");
  await picture.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => (document.querySelector<HTMLImageElement>("img.product-image")?.naturalWidth ?? 0) > 0);
  check("the product's picture loads under the policy", (await picture.getAttribute("referrerpolicy")) === "no-referrer");
  check("the store's summary is shown with its formatting", (await page.locator(".merchant-text strong").innerText()) === "Order summary" && (await page.locator(".merchant-text li").count()) === 2);
  await page.getByRole("button", { name: "Approve $24.44" }).click();
  await page.getByRole("heading", { name: "Checking the checkout at Quiet Kiln" }).waitFor();
  check("nothing asks for a wallet where the owner pays", (await page.getByText(/your wallet/i).count()) === 0);
  api.move("pur_store", "handed_off", { handoff: { reason: "OWNER_PAYMENT", message: "The live checkout matches.", continueUrl: PAY_URL } });
  const pay = page.getByRole("link", { name: "Pay at Quiet Kiln" });
  await pay.waitFor();
  check("the way to pay is the store's own page, in a tab of its own", (await pay.getAttribute("href")) === PAY_URL && (await pay.getAttribute("rel")) === "noopener noreferrer" && (await pay.innerText()).includes("quietkiln.example"));
  check("a store's own page is not said to be Shop's", (await page.getByText("called Approve too").count()) === 0);
  api.move("pur_store", "handed_off", { handoff: { reason: "OWNER_PAYMENT", message: "The live checkout matches.", continueUrl: "https://shop.app/checkouts/r/abc" } });
  await page.reload();
  await pay.waitFor();
  check("the owner is told that the button at Shop charges them", (await page.getByText("that one charges your card").count()) === 1 && (await pay.innerText()).includes("shop.app"));
  await page.screenshot({ path: join(SHOTS, "pay-at-shop.desktop-light.png"), fullPage: true });
  await page.getByRole("button", { name: "I have paid, check now" }).click();
  await page.waitForFunction(() => [...document.querySelectorAll("button")].some((button) => button.textContent === "I have paid, check now" && !button.disabled));
  check("checking asks the API once", posts().filter(({ path }) => path === "/v1/purchases/pur_store/check").length === 1);
  const answers: boolean[] = [];
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.message());
    void (answers.shift() ? dialog.accept() : dialog.dismiss());
  });
  await page.getByRole("button", { name: "I am not buying this" }).click();
  check("calling off asks first, and a no changes nothing", asked.length === 1 && api.find("pur_store").state === "handed_off");
  answers.push(true);
  await page.getByRole("button", { name: "I am not buying this" }).click();
  await page.getByRole("heading", { name: "Nothing was bought" }).waitFor();
  check("a purchase can be called off before paying", api.find("pur_store").state === "abandoned");
  await page.goto(`${app.origin}/`);
  await page.locator('a[href="/purchases/pur_topay"]').first().click();
  answers.push(true);
  await page.getByRole("button", { name: "I am not buying this" }).click();
  await page.getByRole("heading", { name: "This purchase was closed" }).waitFor();
  check("the tab's title follows, also on a page opened from the list", await titleBecomes(page, "This purchase was closed · BrowserNet"), await page.title());
  await page.goto(`${app.origin}/`);
  check("the list leads to the purchase, never past it", (await page.getByRole("heading", { name: "Ready for you to pay" }).count()) === 1 && !(await page.content()).includes(PAY_URL));

  // The store has no price before it knows where to deliver, and only the owner can see to that.
  api.account = STORE_ACCOUNTS.disconnected;
  await page.goto(`${app.origin}/purchases/pur_hold`);
  await page.getByRole("heading", { name: "Waiting for your Shop account" }).waitFor();
  check("a waiting purchase leads to the account", (await page.getByRole("link", { name: "Go to Connections" }).getAttribute("href")) === "/connections");
  check("it names the item and what the store asks for it", await page.getByText("The store lists it at $18.00, before delivery and taxes.").isVisible());
  // Once the account is connected, connecting it is not what is missing.
  api.account = STORE_ACCOUNTS.connected;
  await page.goto(`${app.origin}/purchases/pur_noaddress`);
  await page.getByText("Your Shop account has no delivery address.").waitFor();
  check("nothing leads to a connection that is there already", (await page.getByRole("link", { name: "Go to Connections" }).count()) === 0);
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByRole("heading", { name: /^Getting a price from/ }).waitFor();
  check("trying again asks the API once", posts().filter(({ path }) => path === "/v1/purchases/pur_noaddress/retry").length === 1);

  // The payment page is gone, and two orders could be the one. Only the owner can say which.
  await page.goto(`${app.origin}/purchases/pur_which`);
  await page.getByRole("heading", { name: "Is one of these your order?" }).waitFor();
  const claims = () => posts().filter(({ path }) => path.endsWith("/claim"));
  check("nothing is claimed by looking", claims().length === 0);
  await page.getByRole("button", { name: "Order #1052 is this purchase" }).click();
  await page.getByRole("heading", { name: "Order placed for $24.44" }).waitFor();
  check("the owner's choice is sent once, and becomes the order", claims().length === 1 && claims()[0]?.body === JSON.stringify({ orderId: "history-1052" }) && api.find("pur_which").order?.label === "#1052");
  await page.goto(`${app.origin}/purchases/pur_over`);
  check("a purchase that may be paid is not called unpaid", !/nothing (?:has been|was) (?:paid|bought)/i.test(await page.locator("main").innerText()));

  // Connecting the Shop account, where the sign-in finishes in another window.
  await page.goto(`${app.origin}/connections`);
  answers.push(true);
  await page.getByRole("button", { name: "Disconnect Shop" }).click();
  await page.getByRole("button", { name: "Connect Shop" }).click();
  await page.getByText("WXYZ-2345").waitFor();
  check("the sign-in is a link to Shop", (await page.getByRole("link", { name: "Open Shop" }).getAttribute("href")) === STORE_ACCOUNTS.connecting.signIn.url);
  api.account = STORE_ACCOUNTS.connected;
  await page.getByText("1 Example Way").waitFor();
  check("the page notices the finished sign-in by itself", true);

  // Shop sends the owner back with a code, which goes to the API and leaves the address.
  const finished = () => posts().filter(({ path }) => path === "/v1/store-account/finish");
  await page.goto(`${app.origin}/connections/shop/callback?code=one-time&state=abc`);
  check("the way back from Shop ends on the page about Shop", page.url() === `${app.origin}/connections/shop` && finished().at(-1)?.body === JSON.stringify({ state: "abc", code: "one-time" }), page.url());
  await page.goto(`${app.origin}/connections/shop/callback?error=access_denied&state=abc`);
  check("a no at Shop is passed on too", finished().at(-1)?.body === JSON.stringify({ state: "abc", error: "access_denied" }));
  await page.goto(`${app.origin}/connections/shop/callback?code=one-time`);
  check("an answer that belongs to no sign-in is dropped", page.url() === `${app.origin}/connections/shop` && finished().length === 2);

  // Shopping by text, on the simulated phone.
  await page.goto(`${app.origin}/texts`);
  const field = page.getByLabel("Your text");
  await field.fill("Quiet keyboard under $70");
  await page.keyboard.press("Enter");
  await page.locator(".text-owner").waitFor();
  check("a text is sent once and the field is ready for the next", posts().at(-1)?.body === JSON.stringify({ text: "Quiet keyboard under $70", seen: null }) && (await field.inputValue()) === "" && (await field.evaluate((input) => input === document.activeElement)));
  api.texts = TEXTS;
  const payLink = page.locator(".text a").last();
  await payLink.waitFor();
  check("the answer appears by itself, with links that are isolated", (await payLink.getAttribute("rel")) === "noopener noreferrer" && (await payLink.innerText()).startsWith("quietkiln.example"));
  check("the newest text is in view", await page.locator(".text").last().evaluate((text) => text.getBoundingClientRect().bottom <= (text.closest(".thread")?.getBoundingClientRect().bottom ?? 0)));

  // Connecting the real phone takes its number and nothing else.
  const number = page.getByLabel("Your phone number");
  await number.fill("+1 415 555");
  await page.getByRole("button", { name: "Connect my phone" }).click();
  await page.getByText(NO_PHONE).waitFor();
  check("a wrong number says so, and what was typed stays", (await number.inputValue()) === "+1 415 555");
  await number.fill("+1 415 555 0100");
  await page.keyboard.press("Enter");
  await page.getByText("Almost done. Text “hi” to +1 (415) 555-0199.").waitFor();
  check("the number to text opens Messages", (await page.getByRole("link", { name: "+1 (415) 555-0199" }).getAttribute("href")) === "sms:+14155550199" && posts().at(-1)?.body === JSON.stringify({ owner: "+1 415 555 0100" }));
  await page.getByRole("button", { name: "Let Claude Code answer" }).click();
  await page.getByText("Claude Code, on this computer.").waitFor();
  await page.getByRole("button", { name: "Use simple rules instead" }).click();
  await page.getByText("BrowserNet, by simple rules.").waitFor();
  check("the owner decides who answers", posts().at(-1)?.path === "/v1/texts/helpers" && api.helpers.chosen === null);

  // A key is shown once. An open section stays open while the page refreshes around it.
  await page.goto(`${app.origin}/connections`);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByText("Claude Desktop", { exact: true }).last().click();
  await page.getByRole("button", { name: "Make a key" }).click();
  await page.getByRole("button", { name: "Copy: Claude Desktop settings" }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  check("the copied settings hold the new key", copied.includes(NEW_KEY) && copied.includes('"mcpServers"'));
  await page.waitForTimeout(2_500);
  check("the key stays on screen while the page refreshes", await page.getByText(NEW_KEY).isVisible());
  await page.screenshot({ path: join(SHOTS, "key.desktop-light.png"), fullPage: true });
  await page.reload();
  check("the key is gone after that", !(await page.content()).includes(NEW_KEY));
  answers.push(true);
  await page.getByRole("button", { name: "Disconnect Codex on the work laptop" }).click();
  await page.getByRole("button", { name: "Disconnect Codex on the work laptop" }).waitFor({ state: "detached" });
  check("an agent can be disconnected", api.agents.find(({ id }) => id === "agt_codex")?.disconnectedAt !== null && asked.length === 5);
  check("the list says where an agent signed in from", await page.getByText("Signed in from an app on your own device and agents.example.").count().then((count) => count === 1));

  // Saying yes to an app takes the owner back to it.
  await context.route("http://127.0.0.1:52001/**", (route) => route.fulfill({ contentType: "text/html", body: "<title>App</title>Connected" }));
  await context.route("http://localhost:52000/**", (route) => route.fulfill({ contentType: "text/html", body: "<title>App</title>Connected" }));
  await page.goto(`${app.origin}/connect/cr_new`);
  await page.getByLabel("Name for this agent").fill("Codex at home");
  check("an app that nothing can wake does not get the texts by itself", !(await page.getByLabel(/^Let it answer my texts/).isChecked()) && (await page.getByText("This app can only do that while you keep it waiting for them.").isVisible()));
  await page.getByLabel(/^Let it answer my texts/).check();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.waitForURL("http://127.0.0.1:52001/callback?code=one-time&state=xyz");
  check("a yes carries the chosen name and returns to the app", posts().at(-1)?.body === JSON.stringify({ name: "Codex at home", answersTexts: true }));
  await page.goto(`${app.origin}/connect/cr_local`);
  await page.getByLabel(/^Yes, it is Claude Code/).check();
  check("an agent that is already known needs no name", (await page.getByLabel("Name for this agent").count()) === 0);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.waitForURL("http://localhost:52000/callback?code=one-time&state=xyz");
  check("it comes back as the same agent", posts().at(-1)?.body === JSON.stringify({ agentId: "agt_old", answersTexts: false }));
  await page.goto(`${app.origin}/connect/cr_site`);
  check("a website is called one, and its name stays text", (await page.getByText("This is a website, not an app on this device.").isVisible()) && (await page.locator("h1 b").count()) === 0 && !(await page.locator("h1").innerText()).includes("\u202e"));
  await page.goto(`${app.origin}/connect/cr_claude`);
  check("nobody answers yet, so an app that can be woken may, unless the owner says no", (await page.getByLabel(/^Let it answer my texts/).isChecked()) && (await page.getByText("This app can only do that while").count()) === 0);
  await page.goto(`${app.origin}/connect/cr_texts`);
  check("one that would answer the texts says so first", (await page.getByRole("heading", { level: 1 }).innerText()) === "Let Codex shop for you and answer your texts?" && (await page.getByText("Your YES or NO to a price goes to BrowserNet alone.").isVisible()));

  const { helpers } = api;
  api.helpers = { chosen: "agt_old", available: [{ id: "agt_old", name: "Claude Code", kind: "agent", problem: null, isListening: true, canBeWoken: false, app: null, trouble: null }] };
  await page.reload();
  check("and who would not answer any more", await page.getByText("Claude Code answers your texts now. It stops once you connect this one").isVisible());
  await page.goto(`${app.origin}/connect/cr_posing`);
  const letAnswer = page.getByLabel(/^Let it answer my texts/);
  check("no app takes the texts from the agent that has them by itself", !(await letAnswer.isChecked()) && (await page.getByText("Claude Code answers now, and would stop.").isVisible()));
  await page.getByLabel(/^Yes, it is Claude Code/).check();
  check("and that agent keeps them when it connects again", (await letAnswer.isChecked()) && (await page.getByText("answers now, and would stop.").count()) === 0);
  await page.screenshot({ path: join(SHOTS, "takes-texts.desktop-light.png"), fullPage: true });
  api.helpers = helpers;
  const onPhone = await signedIn(browser, { viewport: { width: 390, height: 844 }, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1" });
  const phonePage = await onPhone.newPage();
  await phonePage.goto(`${app.origin}/connect/cr_texts`);
  check("a phone says that the app is on a computer, and how it ends there", (await phonePage.getByText("An app on a computer", { exact: true }).isVisible()) && (await phonePage.getByText("you end on a page that does not load").isVisible()));
  await phonePage.screenshot({ path: join(SHOTS, "connect-on-phone.png"), fullPage: true });
  await onPhone.close();
  await page.goto(`${app.origin}/connect/cr_posing`);
  check("the end of a long address is not cut", (await page.locator("main").innerText()).includes(".agents.example"));
  await page.getByLabel(/^Yes, it is Claude Code/).check();
  check("an app that uses a known name from a new place is pointed out", await page.getByText("Claude Code has never connected from here before.").isVisible());
  await page.screenshot({ path: join(SHOTS, "posing.desktop-light.png"), fullPage: true });
  await context.close();
}

async function breakIt(browser: Browser, { api, app }: World, bare: RunningConsole): Promise<void> {
  const context = await signedIn(browser, { viewport: { width: 1280, height: 900 } });
  await watch(context);
  const page = await context.newPage();

  // Losing the API while a page is open, then at load.
  await page.goto(`${app.origin}/purchases/pur_submitted`);
  api.mode = "down";
  await page.getByText("so this page may be out of date").waitFor({ timeout: 20_000 });
  await page.screenshot({ path: join(SHOTS, "lost.desktop-light.png"), fullPage: true });
  api.mode = "normal";
  await page.getByText("so this page may be out of date").waitFor({ state: "detached", timeout: 20_000 });
  check("the page says when it lost the API, and recovers", true);

  Object.assign(api, { mode: "empty", agents: [] });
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
}

await mkdir(SHOTS, { recursive: true });
let browser: Browser | undefined;
try {
  // Started where no repo root is above it, the last one has no credentials file to fall back to.
  const [first, second, third, bare] = await Promise.all([openWorld(), openWorld(), openWorld(), startConsole({}, elsewhere)]);
  consoles.push(bare);
  browser = await chromium.launch({ channel: "chrome", headless: true });
  await checkRules(first);
  await Promise.all([takePictures(browser, first), useIt(browser, second), breakIt(browser, third, bare)]);

  // The token, everywhere it must not be.
  check(`token absent from all ${responsesRead} responses`, leaks.length === 0, leaks.join(", "));
  const built = await filesUnder(join(CONSOLE_DIR, ".next"));
  const holding: string[] = [];
  for (const file of built) if ((await readFile(file)).includes(TOKEN)) holding.push(file);
  check(`token absent from all ${built.length} built files`, holding.length === 0, holding.join(", "));
  const scripts = built.filter((file) => file.includes("/.next/static/"));
  const naming: string[] = [];
  for (const file of scripts) if (/BROWSERNET_OWNER_TOKEN|credentials\.json|Bearer |console password/.test(await readFile(file, "utf8"))) naming.push(file);
  check(`no server code in ${scripts.length} browser files`, scripts.length > 0 && naming.length === 0, naming.join(", "));
  check("token and password absent from the console's log", !consoles.some((running) => running.log().includes(TOKEN) || running.log().includes(PASSWORD)));

  // Chrome reports a failed request as a console error. Only the ones this script caused are expected.
  const unexpected = problems.filter((problem) => !/Failed to load resource: (?:the server responded with a status of (?:503|404|401)|net::ERR_FAILED)/.test(problem));
  check("no script errors and no CSP violations", unexpected.length === 0, unexpected.slice(0, 5).join(" | "));
} finally {
  await browser?.close();
  await Promise.all(consoles.map((running) => running.stop()));
  await Promise.all(apis.map((api) => api.close()));
  await rm(elsewhere, { recursive: true, force: true });
}

process.stdout.write(failures === 0 ? "\nAll checks passed.\n" : `\n${failures} failed.\n`);
process.exitCode = failures === 0 ? 0 : 1;
