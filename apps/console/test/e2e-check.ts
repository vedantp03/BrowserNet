/**
 * Connects an agent and buys something with nothing replaced but the shops: the real start, API, console
 * and MCP server, an MCP client that signs in as any agent app would, and the installed Chrome as the
 * owner. Run it with `npm run check:e2e`. It builds the console when that is needed.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { Secret } from "@browsernet/contracts";
import { CONSOLE_USER, consolePassword } from "@browsernet/contracts/console-key";
import { type Browser, type BrowserContextOptions, chromium, devices, type Page } from "playwright";
import { z } from "zod";
import type { RunOptions } from "../../api/src/run.ts";
import { ADDRESS, FakeShop, KEY, STORE } from "../../../packages/shop/test/fake-shop.ts";
import { type FakePhoton, PHOTON_KEY, PROJECT, startFakePhoton } from "../../../packages/texting/test/fake-photon.ts";
import { looksWrong } from "./looks.ts";
import { freePort } from "./ports.ts";
import type { Secrets } from "./run-app.ts";

const RUN_APP = fileURLToPath(new URL("run-app.ts", import.meta.url));
const INVITE = fileURLToPath(new URL("../../api/src/invite.ts", import.meta.url));
const SHOTS = "/tmp/browsernet-console";
const READY_MS = 90_000;

let failures = 0;
function check(name: string, passed: boolean, detail = ""): void {
  if (!passed) failures += 1;
  process.stdout.write(`${passed ? "ok  " : "FAIL"} ${name}${passed || detail === "" ? "" : `: ${detail}`}\n`);
}

interface App {
  apiUrl: string;
  consoleUrl: string;
  dataDir: string;
  /** What it tells the owner in the terminal. */
  password: string;
  /** Ends it as Ctrl+C does and gives its exit code. */
  stop(): Promise<number | null>;
}

async function startApp(makeMode: (apiPort: number) => Promise<RunOptions["mode"]>, secrets: Secrets = {}): Promise<App> {
  const [apiPort, consolePort, dataDir] = [await freePort(), await freePort(), await mkdtemp(join(tmpdir(), "browsernet-e2e-"))];
  const options: RunOptions = { dataDir, consolePort, openBrowser: false, mode: await makeMode(apiPort) };
  // A token that belongs to some other BrowserNet must not get in the way.
  const child: ChildProcess = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), RUN_APP, JSON.stringify(options), JSON.stringify(secrets)], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BROWSERNET_OWNER_TOKEN: "from-another-browsernet" } });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  let output = "";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`BrowserNet did not start in time:\n${output}`)), READY_MS);
    const read = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (!/Credentials: |Agents connect to: /.test(output)) return;
      clearTimeout(timer);
      resolve();
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    void exited.then(() => reject(new Error(`BrowserNet stopped:\n${output}`)));
  }).catch((error: unknown) => {
    child.kill("SIGKILL");
    throw error;
  });
  return {
    apiUrl: `http://localhost:${apiPort}`,
    consoleUrl: `http://localhost:${consolePort}`,
    dataDir,
    password: /Name: owner {2}Password: (\S+)/.exec(output)?.[1] ?? "",
    stop: async () => {
      child.kill("SIGINT");
      return exited;
    },
  };
}

/** An agent app: it registers itself, opens the owner's browser and waits for the answer on a port of its own. */
class AgentApp implements OAuthClientProvider {
  readonly #name: string;
  readonly #port: number;
  readonly #server = createServer((request, response) => {
    const code = new URL(request.url ?? "/", "http://app").searchParams.get("code");
    response.end("You can close this page.");
    if (code !== null) this.#gotCode(code);
  });
  #gotCode: (code: string) => void = () => undefined;
  readonly code = new Promise<string>((resolve) => (this.#gotCode = resolve));
  #client: OAuthClientInformationMixed | undefined;
  #tokens: OAuthTokens | undefined;
  #verifier = "";
  /** What the app would open in the owner's browser. */
  opened: URL | undefined;

  constructor(name: string, port: number) {
    this.#name = name;
    this.#port = port;
    this.#server.listen(port, "127.0.0.1");
  }

  get redirectUrl() {
    return `http://127.0.0.1:${this.#port}/callback`;
  }
  get clientMetadata() {
    return { client_name: this.#name, redirect_uris: [this.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }
  clientInformation = () => this.#client;
  saveClientInformation = (client: OAuthClientInformationMixed) => void (this.#client = client);
  tokens = () => this.#tokens;
  saveTokens = (tokens: OAuthTokens) => void (this.#tokens = tokens);
  redirectToAuthorization = (url: URL) => void (this.opened = url);
  saveCodeVerifier = (verifier: string) => void (this.#verifier = verifier);
  codeVerifier = () => this.#verifier;

  close(): void {
    this.#server.close();
    this.#server.closeAllConnections();
  }
}

type Tools = (name: string, args: Record<string, unknown>) => Promise<{ text: string; data: unknown; isError: boolean }>;

const ProductsSchema = z.object({ products: z.array(z.object({ offers: z.array(z.object({ merchant_id: z.string(), sku: z.string(), price: z.number() })) })).min(1) });
const PurchaseViewSchema = z.object({ purchase: z.looseObject({ purchase_id: z.string(), state: z.string() }) });

async function connect(app: App, page: Page, name: string, agent: AgentApp): Promise<{ tools: Tools; close(): Promise<void>; refused(): Promise<boolean> }> {
  const endpoint = new URL("/mcp", app.apiUrl);
  const first = new StreamableHTTPClientTransport(endpoint, { authProvider: agent });
  const waits = await new Client({ name, version: "1" }).connect(first).then(
    () => false,
    () => agent.opened !== undefined,
  );
  check(`${name}: it has to sign in first`, waits);
  await page.goto(String(agent.opened));
  await page.getByRole("heading", { name: `Let ${name} shop for you?` }).waitFor();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.waitForURL((url) => url.href.startsWith(agent.redirectUrl));
  await first.finishAuth(await agent.code);

  const client = new Client({ name, version: "1" });
  await client.connect(new StreamableHTTPClientTransport(endpoint, { authProvider: agent }));
  const tools: Tools = async (tool, args) => {
    const result = await client.callTool({ name: tool, arguments: args });
    const { content } = z.object({ content: z.array(z.object({ text: z.string() })) }).parse(result);
    return { text: content.map(({ text }) => text).join("\n"), data: result.structuredContent, isError: result.isError === true };
  };
  return { tools, close: () => client.close(), refused: () => tools("list_purchases", {}).then(({ isError }) => isError, () => true) };
}

/** Searches, asks for the first offer, and gives the ID of the purchase once it waits for the owner or for their account. */
async function ask(tools: Tools, query: string, until = "awaiting_approval"): Promise<string> {
  const [offer] = ProductsSchema.parse((await tools("search_products", { query })).data).products.flatMap(({ offers }) => offers);
  if (offer === undefined) throw new Error("no offer");
  const asked = await tools("request_purchase", { merchant_id: offer.merchant_id, sku: offer.sku, quantity: 1, max_total: offer.price * 3, reason: "You asked me to buy one of these.", request_id: `e2e-${query.replaceAll(" ", "-")}` });
  if (asked.isError) throw new Error(asked.text);
  const { purchase_id: id } = PurchaseViewSchema.parse(asked.data).purchase;
  await settle(tools, id, [until]);
  return id;
}

async function settle(tools: Tools, id: string, states: string[]): Promise<{ text: string }> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const result = await tools("wait_for_purchase", { purchase_id: id });
    const { state } = PurchaseViewSchema.parse(result.data).purchase;
    if (states.includes(state)) return result;
    if (["failed", "abandoned", "confirmed", "cancelled"].includes(state) || Date.now() > deadline) throw new Error(`the purchase is ${state}: ${result.text}`);
  }
}

async function newPage(browser: Browser, { password }: App, options: BrowserContextOptions = {}): Promise<{ page: Page; problems: string[] }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...(password !== "" && { httpCredentials: { username: CONSOLE_USER, password } }), ...options });
  await context.route("https://cdn.shopify.com/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>' }));
  const page = await context.newPage();
  const problems: string[] = [];
  page.on("console", (message) => message.type() === "error" && !message.text().includes("/favicon.ico") && message.location().url.startsWith("http://localhost") && problems.push(message.text()));
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("dialog", (dialog) => void dialog.accept());
  return { page, problems };
}

async function practice(browser: Browser, app: App): Promise<void> {
  const { page, problems } = await newPage(browser, app);
  const agent = new AgentApp("Practice Agent", await freePort());
  const { tools, close, refused } = await connect(app, page, "Practice Agent", agent);
  try {
    const id = await ask(tools, "ceramic pour-over");
    await page.goto(app.consoleUrl);
    await page.getByRole("link", { name: "Review and decide" }).click();
    await page.getByText("Written by the agent Practice Agent").waitFor();
    await page.getByRole("button", { name: /^Approve \$/ }).click();
    const { text } = await settle(tools, id, ["confirmed"]);
    await page.getByRole("heading", { name: /^Order placed for \$/ }).waitFor();
    check("practice: an approved purchase is bought, and both sides see it", text.length > 0);
    check("practice: the agent gets a receipt", !(await tools("get_receipt", { purchase_id: id })).isError);

    const forged = { origin: app.consoleUrl, "sec-fetch-site": "same-origin" };
    const knocks = await Promise.all([fetch(app.consoleUrl, { headers: forged }), fetch(`${app.consoleUrl}/connections`, { method: "POST", headers: { ...forged, "next-action": "00" } })]);
    check("practice: a program without the password gets nothing from the console", knocks.every(({ status }) => status === 401));

    await page.goto(`${app.consoleUrl}/connections`);
    await page.getByRole("button", { name: "Disconnect Practice Agent" }).click();
    await page.getByRole("button", { name: "Disconnect Practice Agent" }).waitFor({ state: "detached" });
    check("practice: a disconnected agent is locked out at once", await refused());
    check("practice: no errors in the browser", problems.length === 0, problems.join(" | "));
  } finally {
    await close();
    agent.close();
  }
}

async function live(browser: Browser, app: App, shop: FakeShop): Promise<void> {
  const { page, problems } = await newPage(browser, app);
  const agent = new AgentApp("Live Agent", await freePort());
  const { tools, close } = await connect(app, page, "Live Agent", agent);
  try {
    // The agent is faster than the owner, who has not connected Shop yet.
    const id = await ask(tools, "wool socks", "on_hold");
    await page.goto(`${app.consoleUrl}/texts`);
    await page.getByText(/^BrowserNet: Live Agent picked Merino Wool Socks, \$9\.99 before delivery and taxes\. I need your Shop account/).waitFor({ timeout: 20_000 });
    check("live: the owner gets a link for Shop by text", ((await page.locator(".text a").last().getAttribute("href")) ?? "").startsWith("https://accounts.shop.app/"));
    await page.goto(`${app.consoleUrl}/purchases/${id}`);
    await page.getByRole("heading", { name: "Waiting for your Shop account" }).waitFor();
    await page.screenshot({ path: `${SHOTS}/e2e-hold.png`, fullPage: true });
    await page.goto(app.consoleUrl);
    await page.getByRole("heading", { name: "1 purchase waits for your Shop account" }).waitFor();
    await page.getByRole("link", { name: "Go to Connections" }).click();
    await page.getByRole("button", { name: "Connect Shop" }).click();
    const opened = page.waitForEvent("popup");
    await page.getByRole("link", { name: "Open Shop" }).click();
    const popup = await opened;
    await popup.waitForURL(`${app.consoleUrl}/connections`);
    check("live: Shop leads back to the console", await popup.getByText(ADDRESS.street_address).isVisible());
    await popup.close();
    await page.getByText(ADDRESS.street_address).waitFor({ timeout: 20_000 });
    check("live: the first page notices the finished sign-in by itself", true);

    await settle(tools, id, ["awaiting_approval"]);
    check("live: the same purchase goes on by itself after that", true);
    await page.goto(`${app.consoleUrl}/purchases/${id}`);
    await page.getByRole("heading", { name: "Buy this from Merinos for $18.21?" }).waitFor();
    check("live: the owner sees where it goes", await page.getByText(ADDRESS.street_address).first().isVisible());
    await page.getByRole("button", { name: "Approve $18.21" }).click();
    const pay = page.getByRole("link", { name: /^Pay at Merinos/ });
    await pay.waitFor();
    check("live: the owner gets the store's payment page", ((await pay.getAttribute("href")) ?? "").includes(KEY));
    const waiting = await tools("get_purchase", { purchase_id: id });
    check("live: the agent gets neither that link nor the address", !waiting.text.includes(KEY) && !waiting.text.includes(ADDRESS.street_address) && !JSON.stringify(waiting.data).includes(KEY));
    check("live: the agent is told that nothing is bought yet", waiting.text.includes("Never say that the item was bought"));

    shop.change = (checkout) => ({ ...checkout, status: "completed", order: { id: "gid://shopify/Order/5551234567890", label: "#2042", permalink_url: `https://${STORE}/orders/1` } });
    await page.getByRole("button", { name: "I have paid, check now" }).click();
    await page.getByRole("heading", { name: "Order placed for $18.21" }).waitFor();
    await page.getByText("#2042").waitFor();
    check("live: the order is found after the owner paid", (await tools("get_receipt", { purchase_id: id })).text.includes("#2042"));

    // The same again, by text. What the agent asked for was in the texts as well.
    shop.change = (checkout) => checkout;
    await page.goto(`${app.consoleUrl}/texts`);
    await page.getByText(/^BrowserNet: Ordered: .* order #2042\./).waitFor();
    const agentTexts = await page.getByRole("log").innerText();
    check("live: the owner got the agent's purchase by text", agentTexts.includes("Live Agent wants to buy this for you") && agentTexts.includes("Buy it? Reply YES or NO.") && agentTexts.includes("Pay $18.21"), agentTexts);
    await page.getByLabel("Your text").fill("Find me wool socks under $30");
    await page.keyboard.press("Enter");
    // An agent's request only takes a yes or a no. The owner's own search also takes a wish.
    await page.getByText(/Buy it\? Reply YES, NO or CHEAPER/).waitFor({ timeout: 20_000 });
    await page.screenshot({ path: `${SHOTS}/e2e-texts-asked.png`, fullPage: true });
    await page.getByLabel("Your text").fill("yes");
    await page.keyboard.press("Enter");
    await page.getByText(/Only pay if the page shows/).nth(1).waitFor({ timeout: 20_000 });
    await page.screenshot({ path: `${SHOTS}/e2e-texts.png`, fullPage: true });
    check("live: a yes by text leads to the store's payment page", ((await page.locator(".text a").last().getAttribute("href")) ?? "").includes(KEY));
    check("live: BrowserNet never paid", !shop.received.some(({ tool }) => tool === "complete_checkout"));
    check("live: no errors in the browser", problems.length === 0, problems.join(" | "));
  } finally {
    await close();
    agent.close();
  }
}

/** Real stores without real money: the owner texts, says yes, and nobody has anything to pay. */
async function play(browser: Browser, app: App, shop: FakeShop): Promise<void> {
  const { page, problems } = await newPage(browser, app);
  await page.goto(`${app.consoleUrl}/connections`);
  check("play: every page says what it is", (await page.locator(".mode").innerText()) === "Play money: real stores, but nothing is really bought");
  await page.getByRole("button", { name: "Connect Shop" }).click();
  const opened = page.waitForEvent("popup");
  await page.getByRole("link", { name: "Open Shop" }).click();
  await (await opened).waitForURL(`${app.consoleUrl}/connections`);
  await page.getByText(ADDRESS.street_address).waitFor({ timeout: 20_000 });
  await page.goto(`${app.consoleUrl}/texts`);
  await page.getByLabel("Your text").fill("wool socks under $30");
  await page.keyboard.press("Enter");
  await page.getByText(/This is play money: a YES buys nothing real\./).waitFor({ timeout: 20_000 });
  await page.getByLabel("Your text").fill("yes");
  await page.keyboard.press("Enter");
  await page.getByText(/^BrowserNet: Done with play money: .* for \$18\.21\./).waitFor({ timeout: 20_000 });
  await page.screenshot({ path: `${SHOTS}/e2e-play.png`, fullPage: true });
  check("play: nobody gets the store's payment page", !(await page.content()).includes(KEY));
  await page.goto(app.consoleUrl);
  await page.getByText("Done with play money").waitFor();
  check("play: the store never gets an order", !shop.received.some(({ tool }) => tool === "complete_checkout"));
  check("play: it is kept apart from real purchases", (await readdir(app.dataDir)).includes("play-db") && !(await readdir(app.dataDir)).includes("live-db"));
  check("play: no errors in the browser", problems.length === 0, problems.join(" | "));
}

/** The command that the operator uses, told where this BrowserNet is. */
async function invite(app: App): Promise<string> {
  const { secretKey } = z.object({ secretKey: z.string() }).parse(JSON.parse(await readFile(join(app.dataDir, "shared-key.json"), "utf8")));
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), INVITE], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, BROWSERNET_SECRET_KEY: secretKey, BROWSERNET_API_URL: app.apiUrl, BROWSERNET_CONSOLE_URL: app.consoleUrl } });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  await new Promise((resolve) => child.once("close", resolve));
  return /http\S+/.exec(output)?.[0] ?? "";
}

async function until(photon: FakePhoton, phone: string, wanted: RegExp): Promise<string> {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const last = photon.textsTo(phone).at(-1);
    if (last !== undefined && wanted.test(last)) return last;
  }
  throw new Error(`${wanted.source} never came. The last text was: ${photon.textsTo(phone).at(-1)}`);
}

const CODE = /^(\d{8}) is your BrowserNet code/;

/** Takes a picture for a person to look at, and checks what a program can. */
async function look(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  const wrong = await looksWrong(page);
  if (wrong.length > 0) check(`${name} can be read and fits`, false, wrong.join("; "));
}

/** From the link that somebody was sent to the page that they get when they are in. */
async function signUp(page: Page, app: App, photon: FakePhoton, phone: string, name: string): Promise<void> {
  await page.goto(await invite(app));
  await page.getByRole("heading", { name: "You are invited to BrowserNet" }).waitFor();
  await look(page, `people-${name}-1-invited`);
  if (name === "ann") {
    // A slip in the number must not cost her the invitation.
    await page.getByLabel("Your phone number").fill("+1 415 555 01111");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByText("That is no phone number or email.").waitFor();
    await page.getByLabel("Your phone number").fill("+1 415 555 0112");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("heading", { name: "Text BrowserNet first" }).waitFor();
    await page.getByRole("link", { name: "Use another number" }).click();
    await page.getByRole("heading", { name: "You are invited to BrowserNet" }).waitFor();
    check("people: whoever takes another number still has their invitation", (await page.getByLabel("Your invitation").inputValue()) !== "");
  }
  await page.getByLabel("Your phone number").fill(phone);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("heading", { name: "Text BrowserNet first" }).waitFor();
  await look(page, `people-${name}-2-text-first`);
  if (name === "ben") {
    photon.receive("Hi BrowserNet, this is my phone.", { from: phone, transport: "sms" });
    await page.getByRole("heading", { name: "That came as an SMS" }).waitFor();
    await page.getByText("Nothing comes back?").click();
    await look(page, `people-${name}-2-sms`);
  }
  photon.receive("Hi BrowserNet, this is my phone.", { from: phone });
  // The page notices the text by itself.
  await page.getByRole("heading", { name: "Enter your code" }).waitFor();
  await look(page, `people-${name}-3-code`);
  await page.getByLabel("The code").fill("1234");
  await page.keyboard.press("Enter");
  await page.getByText("That is not the code.").waitFor();
  await look(page, `people-${name}-4-wrong`);
  await page.getByLabel("The code").fill(CODE.exec(await until(photon, phone, CODE))?.[1] ?? "");
  await page.keyboard.press("Enter");
}

/** Two people on one BrowserNet, with nothing replaced but Shop and the service that carries the texts. */
async function people(browser: Browser, app: App, shop: FakeShop, photon: FakePhoton): Promise<void> {
  const [ANN, BEN] = ["+14155550111", "+14155550122"];
  const ann = await newPage(browser, app);
  const { defaultBrowserType: _, ...iphone } = devices["iPhone 15"];
  const ben = await newPage(browser, app, { ...iphone, colorScheme: "dark" });
  const { page } = ann;
  // Only the cookie may carry the session, where no script can read it.
  const leaks: string[] = [];
  for (const { page: watched } of [ann, ben]) {
    watched.context().on("response", async (response) => {
      if ((await response.text().catch(() => "")).includes("bn_session_")) leaks.push(response.url());
    });
  }

  await page.goto(`${app.consoleUrl}/account`);
  await page.getByRole("heading", { name: "Sign in with your phone" }).waitFor();
  check("people: nobody gets in without signing in", page.url() === `${app.consoleUrl}/sign-in?next=%2Faccount` && (await page.getByRole("navigation").count()) === 0);
  await look(page, "people-sign-in");

  // Before the page's scripts have loaded, and in browsers without any, a press still does what the button says.
  const early = await newPage(browser, app, { javaScriptEnabled: false });
  await early.page.goto(`${app.consoleUrl}/sign-in?next=%2Faccount`);
  await early.page.getByLabel("Your phone number").fill("+1 415 555 0133");
  await early.page.getByRole("button", { name: "Continue" }).click();
  await early.page.getByRole("heading", { name: "Enter your code" }).waitFor();
  check("people: a button works before the scripts do", early.page.url() === `${app.consoleUrl}/sign-in/code?next=%2Faccount`);
  await look(early.page, "people-early-code");
  await early.page.getByText("No code comes?").click();
  check("people: the page says how the phone itself can ask for a code", /text “CODE \d{4}”/.test((await early.page.locator("details").textContent()) ?? ""));

  // Scripts that take a while must not take away what somebody has typed by then.
  const slow = await newPage(browser, app);
  let letScriptsIn = (): void => undefined;
  const scripts = new Promise<void>((resolve) => void (letScriptsIn = resolve));
  await slow.page.route(/\.js(\?|$)/, async (route) => {
    await scripts;
    await route.continue();
  });
  await slow.page.goto(`${app.consoleUrl}/sign-in?invitation=0000-0000-0000-0000`, { waitUntil: "commit" });
  await slow.page.getByLabel("Your phone number").fill("+1 415 555 0133");
  letScriptsIn();
  await slow.page.waitForLoadState("networkidle");
  await slow.page.getByLabel("Your invitation").fill("1111-1111-1111-1111");
  await slow.page.getByRole("button", { name: "Continue" }).click();
  await slow.page.getByText("This invitation does not work.").waitFor();
  const typed = [await slow.page.getByLabel("Your phone number").inputValue(), await slow.page.getByLabel("Your invitation").inputValue()];
  check("people: what was typed before the scripts were there stays, also after a refusal", typed.join() === "+1 415 555 0133,1111-1111-1111-1111");
  await slow.page.context().close();

  await signUp(page, app, photon, ANN, "ann");
  await page.getByRole("heading", { name: "Welcome to BrowserNet" }).waitFor();
  check("people: somebody who was invited gets in with their phone", page.url() === `${app.consoleUrl}/`);
  await page.getByRole("link", { name: "Account" }).waitFor();
  await until(photon, ANN, /^Welcome to BrowserNet/);
  await look(page, "people-ann-5-start");

  // On a phone, and on the way to connecting an agent.
  await signUp(ben.page, app, photon, BEN, "ben");
  await ben.page.getByRole("heading", { name: "Welcome to BrowserNet" }).waitFor();
  await look(ben.page, "people-ben-5-start");

  // Left open while everything else happens in other windows.
  const start = await page.context().newPage();
  await start.goto(app.consoleUrl);
  await start.getByRole("link", { name: "Choose your agent" }).waitFor();

  const agent = new AgentApp("Ann's Agent", await freePort());
  const { tools, close } = await connect(app, page, "Ann's Agent", agent);
  try {
    await until(photon, ANN, /^Ann's Agent can shop for you now\./);
    check("people: a connected agent texts its owner by itself, and nobody else", !photon.textsTo(BEN).join().includes("Ann's Agent"));
    await start.getByText("Connect your shopping agent - done").waitFor();
    await look(start, "people-ann-5-start-agent");
    await page.goto(`${app.consoleUrl}/connections`);
    await look(page, "people-connections");
    check("people: an app that needs a program on this computer is not offered", (await page.getByText("Claude Desktop").count()) === 0);
    await page.getByRole("button", { name: "Connect Shop" }).click();
    const opened = page.waitForEvent("popup");
    await page.getByRole("link", { name: "Open Shop" }).click();
    await (await opened).waitForURL(`${app.consoleUrl}/connections`);
    await page.getByText(ADDRESS.street_address).waitFor({ timeout: 20_000 });
    await start.getByText("Everything is connected.").waitFor();
    await look(start, "people-ann-5-start-ready");

    const id = await ask(tools, "wool socks");
    await until(photon, ANN, /Buy it\? Reply YES or NO\.$/);
    await start.getByRole("heading", { name: "1 purchase is waiting for you" }).waitFor();
    check("people: the start page follows what happens elsewhere", true);
    await start.close();
    await ben.page.goto(`${app.consoleUrl}/purchases/${id}`);
    const seen = await ben.page.content();
    // The browser reports the missing page as an error, which here is what should happen.
    check("people: the other's purchase does not exist for them", ben.problems.splice(0).every((problem) => problem.includes("404")));
    check("people: one of them finds nothing of the other's", !seen.includes(ADDRESS.street_address) && !seen.includes("Merino"));
    await ben.page.goto(`${app.consoleUrl}/connections`);
    check("people: not even their agents", (await ben.page.getByText("Ann's Agent").count()) === 0);
    photon.receive("YES", { from: BEN });
    await until(photon, BEN, /There is nothing to answer right now/);
    photon.receive("YES", { from: ANN });
    await until(photon, ANN, /^Done with play money: Merino Wool Socks/);
    await settle(tools, id, ["confirmed"]);
    check("people: a YES counts for whoever sent it", true);

    await page.goto(`${app.consoleUrl}/texts`);
    await page.getByText(/^BrowserNet: Done with play money/).waitFor();
    await look(page, "people-texts");
    check("people: the phone that somebody signs in with stays connected", (await page.getByRole("button", { name: /Disconnect/ }).count()) === 0 && !(await page.getByRole("log").innerText()).includes("your BrowserNet code"));
    await page.goto(`${app.consoleUrl}/account`);
    await page.getByRole("heading", { name: "Your account" }).waitFor();
    await look(page, "people-account");
    await ben.page.goto(`${app.consoleUrl}/account`);
    await look(ben.page, "people-ben-account");
    await early.page.context().addCookies(await ben.page.context().cookies());
    await early.page.goto(`${app.consoleUrl}/account`);
    check("people: nothing is deleted before the page can ask", await early.page.getByRole("button", { name: "Delete my account" }).isDisabled());
    await early.page.getByRole("button", { name: "Sign out", exact: true }).click();
    await early.page.getByRole("heading", { name: "Sign in with your phone" }).waitFor();
    // That was his session, so his page finds out as well. The answer that tells it counts as an error in the browser.
    await ben.page.getByRole("heading", { name: "Sign in with your phone" }).waitFor();
    check("people: the account page follows what happens elsewhere", ben.problems.splice(0).every((problem) => problem.includes("401")));
    await ben.page.getByLabel("Your phone number").fill(BEN);
    await ben.page.getByRole("button", { name: "Continue" }).click();
    await ben.page.getByRole("heading", { name: "Enter your code" }).waitFor();
    await ben.page.getByLabel("The code").fill(CODE.exec(await until(photon, BEN, CODE))?.[1] ?? "");
    await ben.page.getByRole("button", { name: "Sign in" }).click();
    await ben.page.getByRole("heading", { name: "Your account" }).waitFor();

    // A page that is open somewhere else notices that it was signed out.
    const second = await page.context().newPage();
    await second.goto(`${app.consoleUrl}/texts`);
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.getByRole("heading", { name: "Sign in with your phone" }).waitFor();
    await second.getByRole("heading", { name: "Sign in with your phone" }).waitFor();
    check("people: signing out holds for every window", second.url() === `${app.consoleUrl}/sign-in?next=%2Ftexts`);
    await second.close();
    await page.goto(`${app.consoleUrl}/purchases/${id}`);
    await page.getByLabel("Your phone number").fill("(415) 555-0111");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByLabel("The code").fill(CODE.exec(await until(photon, ANN, CODE))?.[1] ?? "");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("heading", { name: /Merino|play money/i }).first().waitFor();
    check("people: signing in again leads to the page that they wanted", page.url() === `${app.consoleUrl}/purchases/${id}`);

    // Somebody else keeps asking for codes for this phone.
    for (let asked = 0; asked < 6; asked += 1) await fetch(`${app.apiUrl}/v1/phone-sign-ins`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ phone: ANN }) });
    const other = await newPage(browser, app);
    await other.page.goto(`${app.consoleUrl}/sign-in`);
    await other.page.getByLabel("Your phone number").fill(ANN);
    await other.page.keyboard.press("Enter");
    await other.page.getByRole("heading", { name: "Ask for your code by text" }).waitFor();
    await look(other.page, "people-ann-6-ask-by-text");
    const wanted = await other.page.getByText(/^CODE \d{4}$/).innerText();
    const codesBefore = photon.textsTo(ANN).length;
    photon.receive(wanted, { from: ANN });
    await other.page.getByRole("heading", { name: "Enter your code" }).waitFor();
    for (const deadline = Date.now() + 10_000; photon.textsTo(ANN).length === codesBefore && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 50));
    await other.page.getByLabel("The code").fill(CODE.exec(photon.textsTo(ANN).at(-1) ?? "")?.[1] ?? "");
    await other.page.keyboard.press("Enter");
    await other.page.getByRole("link", { name: "Account" }).waitFor();
    check("people: nobody can be kept out by somebody who knows their number", other.problems.length === 0, other.problems.join(" | "));

    await ben.page.getByRole("button", { name: "Delete my account" }).click();
    await ben.page.getByText("Your account is deleted").waitFor();
    await look(ben.page, "people-deleted");
    check("people: a deleted account gives its place at the phone service back", photon.seats.map(({ handle }) => handle).join() === ANN);
    check("people: the store never gets an order", !shop.received.some(({ tool }) => tool === "complete_checkout"));
    check("people: no page and no answer contains a session", leaks.length === 0, leaks.join());
    check("people: no errors in the browser", [...ann.problems, ...ben.problems].length === 0, [...ann.problems, ...ben.problems].join(" | "));
  } finally {
    await close();
    agent.close();
  }
}

/** Browsers and agents take either address for "localhost", so a stranger on one of them would get the owner's password. */
async function strangersCanListen({ apiUrl, consoleUrl }: App): Promise<string[]> {
  const open: string[] = [];
  for (const { port } of [new URL(apiUrl), new URL(consoleUrl)]) {
    for (const host of ["127.0.0.1", "::1"]) {
      const stranger = createServer();
      const got = await new Promise<boolean>((resolve) => stranger.once("error", () => resolve(false)).listen({ host, port: Number(port), exclusive: true }, () => resolve(true)));
      if (got) open.push(`${host}:${port}`);
      await new Promise((resolve) => (got ? stranger.close(resolve) : resolve(null)));
    }
  }
  return open;
}

/** Everything BrowserNet keeps is for the owner's eyes only. */
async function checkFiles(app: App): Promise<void> {
  const names = (await readdir(app.dataDir)).filter((name) => name.endsWith(".json"));
  const modes = await Promise.all(names.map(async (name) => ((await stat(join(app.dataDir, name))).mode & 0o777).toString(8)));
  check("the kept secrets are readable by their owner only", names.includes("agents.json") && modes.every((mode) => mode === "600"), `${names.join()} ${modes.join()}`);
  const agents = await readFile(join(app.dataDir, "agents.json"), "utf8");
  const { agentKey, ownerToken } = z.object({ agentKey: z.string(), ownerToken: z.string() }).parse(JSON.parse(await readFile(join(app.dataDir, "credentials.json"), "utf8")));
  check("the list of agents holds no key", !agents.includes(agentKey));
  check("the terminal tells the owner the right password", app.password === consolePassword(ownerToken));
}

const shop = await new FakeShop().start();
const playShop = await new FakeShop().start();
const sharedShop = await new FakeShop().start();
const photon = await startFakePhoton();
const apps: App[] = [];
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  // One after the other, because the first may have to build the console.
  const liveApp = await startApp(async (port) => ({ kind: "live", port, shop: { url: shop.url, authUrl: shop.url } }), { shop: shop.registration.clientSecret });
  apps.push(liveApp);
  const practiceApp = await startApp(async (api) => ({ kind: "practice", ports: { api, sandbox: 0, payment: 0, rogue: 0 }, timeScale: 0.2 }));
  apps.push(practiceApp);
  const playApp = await startApp(async (port) => ({ kind: "live", playMoney: true, port, shop: { url: playShop.url, authUrl: playShop.url } }), { shop: playShop.registration.clientSecret });
  apps.push(playApp);
  const sharedApp = await startApp(async (port) => ({ kind: "shared", playMoney: true, port, photon: { projectId: PROJECT, apiKey: new Secret(""), baseUrl: photon.url }, shop: { url: sharedShop.url, authUrl: sharedShop.url } }), { shop: sharedShop.registration.clientSecret, photon: PHOTON_KEY });
  apps.push(sharedApp);
  await Promise.all([practice(browser, practiceApp), live(browser, liveApp, shop), play(browser, playApp, playShop), people(browser, sharedApp, sharedShop, photon)]);
  await Promise.all(apps.filter((app) => app !== sharedApp).map(checkFiles));
  check("the key of a shared BrowserNet is readable by its owner only", ((await stat(join(sharedApp.dataDir, "shared-key.json"))).mode & 0o777) === 0o600);
  const open = (await Promise.all(apps.map(strangersCanListen))).flat();
  check("no other program can listen where BrowserNet and its console are", open.length === 0, open.join());
} catch (error) {
  check("the run reached its end", false, error instanceof Error ? error.message : String(error));
} finally {
  await browser.close();
  const codes = await Promise.all(apps.map((app) => app.stop()));
  check("BrowserNet and its console stop cleanly", codes.every((code) => code === 0), codes.join());
  const free = (await Promise.all(apps.map(strangersCanListen))).flat();
  check("and leave their addresses free again", free.length === apps.length * 4, free.join());
  await Promise.all(apps.map(({ dataDir }) => rm(dataDir, { recursive: true, force: true })));
  await Promise.all([shop.stop(), playShop.stop(), sharedShop.stop(), photon.close()]);
}

process.stdout.write(failures === 0 ? "\nAll checks passed.\n" : `\n${failures} failed.\n`);
process.exitCode = failures === 0 ? 0 : 1;
