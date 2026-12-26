/**
 * Connects an agent and buys something with nothing replaced but the shops: the real start, API, console
 * and MCP server, an MCP client that signs in as any agent app would, and the installed Chrome as the
 * owner. Run it with `npm run check:e2e`. It builds the console when that is needed.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { Secret } from "@browsernet/contracts";
import { CONSOLE_USER, consolePassword } from "@browsernet/contracts/console-key";
import { TOO_MUCH_AT_ONCE } from "@browsernet/contracts/entrance";
import { type Browser, type BrowserContextOptions, chromium, devices, type Page, type Route } from "playwright";
import { z } from "zod";
import { installFakeSystem } from "../../agent/test/fake-system.ts";
import type { RunOptions } from "../../api/src/run.ts";
import { installFakePrograms } from "../../../packages/programs/test/fake-programs.ts";
import { LONG_AGO, ADDRESS, FakeShop, KEY, STORE } from "../../../packages/shop/test/fake-shop.ts";
import { type FakePhoton, PHOTON_KEY, PROJECT, startFakePhoton } from "../../../packages/texting/test/fake-photon.ts";
import { type Front, PUBLIC_NAME, startFront } from "./front.ts";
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
  /** On this computer. */
  apiUrl: string;
  /** Where people open it. */
  consoleUrl: string;
  /** Set when it is on the internet. */
  front: Front | null;
  /** Every address on this computer that nobody else may have. */
  local: string[];
  dataDir: string;
  /** What it tells the owner in the terminal. */
  password: string;
  /** Ends it as Ctrl+C does and gives its exit code. */
  stop(): Promise<number | null>;
}

async function startApp(makeMode: (apiPort: number, internet: { url: string; port: number; visitorHeader: string }) => Promise<RunOptions["mode"]>, secrets: Secrets = {}, isPublic = false): Promise<App> {
  const gatePort = await freePort();
  const front = isPublic ? await startFront(gatePort) : null;
  const [apiPort, consolePort, dataDir] = [await freePort(), await freePort(), await mkdtemp(join(tmpdir(), "browsernet-e2e-"))];
  const options: RunOptions = { dataDir, consolePort, openBrowser: false, mode: await makeMode(apiPort, { url: front?.url ?? "", port: gatePort, visitorHeader: "fly-client-ip" }) };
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
  }).catch(async (error: unknown) => {
    child.kill("SIGKILL");
    await front?.close();
    throw error;
  });
  const local = [`http://localhost:${apiPort}`, `http://localhost:${consolePort}`];
  return {
    apiUrl: `http://localhost:${apiPort}`,
    consoleUrl: front?.url ?? `http://localhost:${consolePort}`,
    front,
    local,
    dataDir,
    password: /Name: owner {2}Password: (\S+)/.exec(output)?.[1] ?? "",
    stop: async () => {
      child.kill("SIGINT");
      const code = await exited;
      await front?.close();
      return code;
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

/** Lets an app ask for its owner's consent, and gives the page where they answer. */
async function askToConnect(app: App, name: string, agent: AgentApp) {
  const endpoint = new URL("/mcp", app.front?.url ?? app.apiUrl);
  const options = { authProvider: agent, ...(app.front && { fetch: app.front.fetch }) };
  const first = new StreamableHTTPClientTransport(endpoint, options);
  const waits = await new Client({ name, version: "1" }).connect(first).then(
    () => false,
    () => agent.opened !== undefined,
  );
  return { endpoint, options, first, waits, address: String(agent.opened) };
}

/** `before` gets the address of the page where the owner answers. */
async function connect(app: App, page: Page, name: string, agent: AgentApp, before: (address: string) => Promise<void> = async () => undefined): Promise<{ tools: Tools; close(): Promise<void>; refused(): Promise<boolean> }> {
  const { endpoint, options, first, waits, address } = await askToConnect(app, name, agent);
  check(`${name}: it has to sign in first`, waits);
  await before(address);
  await page.goto(address);
  await page.getByRole("heading", { name: `Let ${name} shop for you?` }).waitFor();
  const answersTexts = page.getByLabel(/^Let it answer my texts/);
  // This one is only there for shopping.
  check(`${name}: it does not get the texts by itself, because nothing can wake it`, !(await answersTexts.isChecked()));
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.waitForURL((url) => url.href.startsWith(agent.redirectUrl));
  await first.finishAuth(await agent.code);

  const client = new Client({ name, version: "1" });
  await client.connect(new StreamableHTTPClientTransport(endpoint, options));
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

async function newPage(browser: Browser, { password, consoleUrl, front }: App, options: BrowserContextOptions = {}): Promise<{ page: Page; problems: string[] }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: front !== null, ...(password !== "" && { httpCredentials: { username: CONSOLE_USER, password } }), ...options });
  await context.route("https://cdn.shopify.com/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>' }));
  const page = await context.newPage();
  const problems: string[] = [];
  page.on("console", (message) => message.type() === "error" && !message.text().includes("/favicon.ico") && message.location().url.startsWith(consoleUrl) && problems.push(message.text()));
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
    await page.getByText(/^BrowserNet: Live Agent picked "Merino Wool Socks", \$9\.99 before delivery and taxes\. I need your Shop account/).waitFor({ timeout: 20_000 });
    check("live: the owner gets a link for Shop by text", ((await page.locator(".text a").last().getAttribute("href")) ?? "").startsWith("https://accounts.shop.app/"));
    await page.goto(`${app.consoleUrl}/purchases/${id}`);
    await page.getByRole("heading", { name: "Waiting for your Shop account" }).waitFor();
    await page.screenshot({ path: `${SHOTS}/e2e-hold.png`, fullPage: true });
    await page.goto(app.consoleUrl);
    await page.getByRole("heading", { name: "1 purchase waits for your Shop account" }).waitFor();
    await page.getByRole("link", { name: "Go to Connections" }).click();
    const other = await page.context().newPage();
    await other.goto(`${app.consoleUrl}/connections`);
    await page.getByRole("button", { name: "Connect Shop" }).click();
    await page.waitForURL(`${app.consoleUrl}/connections/shop`);
    check("live: one press leads to Shop, and Shop leads back", await page.getByText(ADDRESS.street_address).isVisible());
    await other.getByText(ADDRESS.street_address).waitFor({ timeout: 20_000 });
    await other.close();
    check("live: another page notices the finished sign-in by itself", true);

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
  await page.waitForURL(`${app.consoleUrl}/connections/shop`);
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
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), INVITE], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, BROWSERNET_SECRET_KEY: secretKey, BROWSERNET_API_URL: app.apiUrl, ...(app.front ? { BROWSERNET_PUBLIC_URL: app.front.url } : { BROWSERNET_CONSOLE_URL: app.consoleUrl }) } });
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
async function signUp(page: Page, app: App, photon: FakePhoton, phone: string, name: string, label: string): Promise<void> {
  await page.goto(await invite(app));
  await page.getByRole("heading", { name: "You are invited to BrowserNet" }).waitFor();
  await look(page, `${label}-${name}-1-invited`);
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
    check(`${label}: whoever takes another number still has their invitation`, (await page.getByLabel("Your invitation").inputValue()) !== "");
  }
  await page.getByLabel("Your phone number").fill(phone);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("heading", { name: "Text BrowserNet first" }).waitFor();
  await look(page, `${label}-${name}-2-text-first`);
  if (name === "ben") {
    photon.receive("Hi BrowserNet, this is my phone.", { from: phone, transport: "sms" });
    await page.getByRole("heading", { name: "That came as an SMS" }).waitFor();
    await page.getByText("Nothing comes back?").click();
    await look(page, `${label}-${name}-2-sms`);
  }
  photon.receive("Hi BrowserNet, this is my phone.", { from: phone });
  // The page notices the text by itself.
  await page.getByRole("heading", { name: "Enter your code" }).waitFor();
  await look(page, `${label}-${name}-3-code`);
  await page.getByLabel("The code").fill("1234");
  await page.keyboard.press("Enter");
  await page.getByText("That is not the code.").waitFor();
  await look(page, `${label}-${name}-4-wrong`);
  await page.getByLabel("The code").fill(CODE.exec(await until(photon, phone, CODE))?.[1] ?? "");
  await page.keyboard.press("Enter");
}

const SESSION_ZONE = "Asia/Kolkata";

/** Whether the page says a time of the last few minutes as the clocks in that zone show it. */
function saysNow(text: string, timeZone: string): boolean {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return Array.from({ length: 6 }, (_, minutes) => format.format(Date.now() - minutes * 60_000).replace(/\u202f/g, " ")).some((time) => text.includes(`Since ${time}`));
}

/** Deals with the next thing that a form or a button sends, in place of the way to the server. */
async function nextSent(page: Page, handle: (route: Route) => Promise<void>): Promise<void> {
  let isDone = false;
  await page.route("**/*", async (route) => {
    if (isDone || route.request().method() !== "POST") return route.fallback();
    isDone = true;
    await handle(route);
  });
}

/** As the entrance answers when a network sends too much. */
const turnAway = (route: Route): Promise<void> => route.fulfill({ status: 429, contentType: "text/plain", body: `${TOO_MUCH_AT_ONCE}\n` });

/** Keeps the scripts of a page back, as a slow connection does, until the function that this gives is called. */
async function holdScripts(page: Page): Promise<() => void> {
  let letIn = (): void => undefined;
  const waiting = new Promise<void>((resolve) => void (letIn = resolve));
  await page.route(/\.js(\?|$)/, async (route) => {
    await waiting;
    await route.continue();
  });
  return letIn;
}

/** The name of the test's own address leads nowhere, except in Chrome and in this. */
const FINDS_IT = `--import=data:text/javascript,${encodeURIComponent(`import dns from "node:dns"; const { lookup } = dns; dns.lookup = (name, ...rest) => lookup(name === "${PUBLIC_NAME}" ? "127.0.0.1" : name, ...rest);`)}`;

/** Somebody's own computer: they run the line from the page once, say yes in the browser, and only text from then on. */
async function answeredByOwnAgent(page: Page, app: App, photon: FakePhoton, phone: string, label: string): Promise<void> {
  const address = app.front?.url ?? app.apiUrl;
  const home = await mkdtemp(join(tmpdir(), "browsernet-own-"));
  const programs = await installFakePrograms(join(home, "bin"), ["codex"]);
  await programs.plan({ calls: [{ tool: "list_purchases", args: {} }], say: "Yes, they are **warm**." });
  await page.goto(`${app.consoleUrl}/texts`);
  await page.getByText("BrowserNet, by simple rules.").waitFor();
  check(`${label}: the page has the line that lets an own agent answer`, (await page.locator(".copy").innerText()).includes(`curl -fsSL ${address}/agent.mjs -o ~/browsernet-agent.mjs && node ~/browsernet-agent.mjs --stay`));
  await look(page, `${label}-answers-1-rules`);

  const file = join(home, "browsernet-agent.mjs");
  await writeFile(file, await (await (app.front?.fetch ?? fetch)(`${address}/agent.mjs`)).text());
  await writeFile(join(home, "front.pem"), app.front?.certificate ?? "");
  const system = await installFakeSystem(join(home, "bin"), { NODE_OPTIONS: FINDS_IT });
  const options = { cwd: home, env: { NODE_ENV: "production" as const, HOME: home, PATH: `${join(home, "bin")}:/usr/bin:/bin`, NODE_OPTIONS: FINDS_IT, ...(app.front && { NODE_EXTRA_CA_CERTS: join(home, "front.pem") }) } };
  const child = spawn(process.execPath, [file, "--stay"], { ...options, stdio: ["ignore", "pipe", "pipe"] });
  const ended = new Promise((resolve) => child.once("close", resolve));
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
  const says = async (wanted: RegExp): Promise<string> => {
    for (const deadline = Date.now() + 20_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 50))) {
      const found = wanted.exec(output);
      if (found !== null) return found[0];
    }
    throw new Error(`The program never said ${wanted.source}, but: ${output}`);
  };
  try {
    const asked = await page.context().newPage();
    await asked.goto(await says(/https?:\S+\/oauth\/authorize\S+/));
    await asked.getByRole("heading", { name: "Let Codex shop for you and answer your texts?" }).waitFor();
    await look(asked, `${label}-answers-2-asks`);
    await asked.getByRole("button", { name: "Connect", exact: true }).click();
    await asked.getByText("You can close this page").waitFor();
    await look(asked, `${label}-answers-3-done`);
    await asked.close();
    await says(/Done\. Codex answers your texts from now on, also after a restart/);
    await ended;
    check(`${label}: the line has done its work, and the terminal can be closed`, child.exitCode === 0, output);
    await until(photon, phone, /^Codex answers your texts from now on/);
    await page.getByText("It is listening.").waitFor();
    await look(page, `${label}-answers-4-listening`);
    photon.receive("are the socks warm?", { from: phone });
    await until(photon, phone, /^Codex: Yes, they are warm\.$/);
    const [trial, start] = await programs.starts("codex");
    check(`${label}: it was tried first, without any tools`, trial?.mcp === null);
    // An agent only ever sees what it has asked for itself.
    check(`${label}: somebody's own agent answers their texts, and can use BrowserNet's tools`, start?.input.endsWith("The owner texts: are the socks warm?") === true && start.results.join().includes("You have not requested any purchases"), `${start?.input} ${start?.results.join()}`);
    await promisify(execFile)(process.execPath, [file, "--stop"], options);
    await page.getByText("It is not listening right now").waitFor();
    await look(page, `${label}-answers-5-away`);
    await page.getByRole("button", { name: "Use simple rules instead" }).click();
    await page.getByText("BrowserNet, by simple rules.").waitFor();
    check(`${label}: the page follows whether it listens`, true);
  } finally {
    child.kill("SIGKILL");
    await ended;
    await system.endAll();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Everything after connecting an agent, on a phone that has never opened BrowserNet: from the first text to the receipt. */
async function onlyByText(browser: Browser, app: App, photon: FakePhoton, phone: string, label: string): Promise<void> {
  const { defaultBrowserType: _, ...iphone } = devices["iPhone 15"];
  photon.receive("wool socks under $30", { from: phone });
  const asked = await until(photon, phone, /\/connections\/shop\n/);
  const link = /https:\S+/.exec(asked)?.[0] ?? "";
  check(`${label}: the text about Shop leads to BrowserNet's own page`, link === `${app.consoleUrl}/connections/shop`, asked);
  const { page, problems } = await newPage(browser, app, iphone);
  await page.goto(link);
  await page.getByLabel("Your phone number").fill(phone);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("heading", { name: "Enter your code" }).waitFor();
  await page.getByLabel("The code").fill(CODE.exec(await until(photon, phone, CODE))?.[1] ?? "");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("heading", { name: "Connect Shop", exact: true }).waitFor();
  await look(page, `${label}-text-1-shop`);
  const early = await newPage(browser, app, { ...iphone, javaScriptEnabled: false });
  await early.page.context().addCookies(await page.context().cookies());
  await early.page.goto(link);
  await early.page.getByRole("button", { name: "Connect Shop" }).click();
  check(`${label}: a press before the scripts are there leads to a link to Shop`, ((await early.page.getByRole("link", { name: "Open Shop" }).getAttribute("href")) ?? "").includes("/oauth/authorize?"));
  await early.page.context().close();
  await page.reload();
  await page.getByRole("button", { name: "Stop connecting" }).click();
  await page.getByRole("button", { name: "Connect Shop" }).click();
  await page.getByRole("heading", { name: "Shop is connected" }).waitFor();
  await look(page, `${label}-text-2-connected`);
  check(`${label}: and back to the texts`, ((await page.getByRole("main").getByRole("link").first().getAttribute("href")) ?? "").startsWith("sms:+"));
  await until(photon, phone, /Buy it\? Reply YES, NO or CHEAPER\./);
  // It lasts, so nothing is said about an end.
  check(`${label}: the connection from a text lasts`, photon.textsTo(phone).includes("Shop is connected. I am getting the full price now."));
  photon.receive("YES", { from: phone });
  await until(photon, phone, /^Done with play money: /);
  check(`${label}: from the first text to the receipt, with one link`, problems.length === 0, problems.join(" | "));
  await page.context().close();
}

/** Two people on one BrowserNet, with nothing replaced but Shop, the service that carries the texts and the network in front. */
async function people(browser: Browser, app: App, shop: FakeShop, photon: FakePhoton, label: string): Promise<void> {
  const [ANN, BEN] = ["+14155550111", "+14155550122"];
  const ann = await newPage(browser, app, { timezoneId: SESSION_ZONE });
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
  check(`${label}: nobody gets in without signing in`, page.url() === `${app.consoleUrl}/sign-in?next=%2Faccount` && (await page.getByRole("navigation").count()) === 0);
  await look(page, `${label}-sign-in`);

  // Before the page's scripts have loaded, and in browsers without any, a press still does what the button says.
  const early = await newPage(browser, app, { javaScriptEnabled: false });
  await early.page.goto(`${app.consoleUrl}/sign-in?next=%2Faccount`);
  await early.page.getByLabel("Your phone number").fill("+1 415 555 0133");
  await early.page.getByRole("button", { name: "Continue" }).click();
  await early.page.getByRole("heading", { name: "Enter your code" }).waitFor();
  check(`${label}: a button works before the scripts do`, early.page.url() === `${app.consoleUrl}/sign-in/code?next=%2Faccount`);
  await look(early.page, `${label}-early-code`);
  await early.page.getByText("No code comes?").click();
  check(`${label}: the page says how the phone itself can ask for a code`, /text “CODE \d{4}”/.test((await early.page.locator("details").textContent()) ?? ""));

  // Scripts that take a while must not take away what somebody has typed by then.
  const slow = await newPage(browser, app);
  const letScriptsIn = await holdScripts(slow.page);
  await slow.page.goto(`${app.consoleUrl}/sign-in?invitation=0000-0000-0000-0000`, { waitUntil: "commit" });
  await slow.page.getByLabel("Your phone number").fill("+1 415 555 0133");
  letScriptsIn();
  await slow.page.waitForLoadState("networkidle");
  await slow.page.getByLabel("Your invitation").fill("1111-1111-1111-1111");
  await slow.page.getByRole("button", { name: "Continue" }).click();
  await slow.page.getByText("This invitation does not work.").waitFor();
  const typed = [await slow.page.getByLabel("Your phone number").inputValue(), await slow.page.getByLabel("Your invitation").inputValue()];
  check(`${label}: what was typed before the scripts were there stays, also after a refusal`, typed.join() === "+1 415 555 0133,1111-1111-1111-1111");
  await nextSent(slow.page, turnAway);
  await slow.page.getByRole("button", { name: "Continue" }).click();
  await slow.page.getByText(TOO_MUCH_AT_ONCE).waitFor();
  check(`${label}: a form that is turned away says why, and keeps what was typed`, (await slow.page.getByLabel("Your phone number").inputValue()) === "+1 415 555 0133");
  await slow.page.context().close();

  await signUp(page, app, photon, ANN, "ann", label);
  await page.getByRole("heading", { name: "Welcome to BrowserNet" }).waitFor();
  check(`${label}: somebody who was invited gets in with their phone`, page.url() === `${app.consoleUrl}/`);
  await page.getByRole("link", { name: "Account" }).waitFor();
  await until(photon, ANN, /^Welcome to BrowserNet/);
  await look(page, `${label}-ann-5-start`);

  // On a phone, and on the way to connecting an agent.
  await signUp(ben.page, app, photon, BEN, "ben", label);
  await ben.page.getByRole("heading", { name: "Welcome to BrowserNet" }).waitFor();
  await look(ben.page, `${label}-ben-5-start`);

  // Left open while everything else happens in other windows.
  const start = await page.context().newPage();
  await start.goto(app.consoleUrl);
  await start.getByText(/Which AI do you use\?$/).waitFor();
  check(`${label}: the first page offers what works in any browser when it can be reached`, (await start.getByText("ChatGPT", { exact: true }).count()) === (app.front === null ? 0 : 1));
  for (const name of app.front === null ? ["I do not have one"] : ["Claude", "I do not have one"]) {
    await start.getByText(name, { exact: true }).click();
    await look(start, `${label}-start-${name.replaceAll(" ", "-").toLowerCase()}`);
  }
  await start.getByText("Claude Code, Codex, OpenCode or OpenClaw").click();
  check(`${label}: the first page has the line that connects an own agent`, (await start.locator("details[open] .copy").first().innerText()).includes("/agent.mjs -o ~/browsernet-agent.mjs && node ~/browsernet-agent.mjs --stay"));

  const agent = new AgentApp("Ann's Agent", await freePort());
  const { tools, close } = await connect(app, page, "Ann's Agent", agent, async (address) => {
    const asked = await page.context().newPage();
    const letIn = await holdScripts(asked);
    await asked.goto(address, { waitUntil: "commit" });
    const [yes, no] = [asked.getByRole("button", { name: "Connect", exact: true }), asked.getByRole("button", { name: "Do not connect" })];
    await yes.waitFor();
    check(`${label}: nobody can answer an app before the page can lead back to it`, (await yes.isDisabled()) && (await no.isDisabled()) && ((await asked.locator("noscript").textContent()) ?? "").includes("needs JavaScript"));
    letIn();
    await asked.getByLabel("Name for this agent").fill("Kitchen agent");
    await nextSent(asked, turnAway);
    await yes.click();
    await asked.getByText(TOO_MUCH_AT_ONCE).waitFor();
    check(`${label}: a refused answer to an app keeps the name that was typed`, (await asked.getByLabel("Name for this agent").inputValue()) === "Kitchen agent");
    await look(asked, `${label}-connect-refused`);
    await asked.close();
  });
  try {
    await until(photon, ANN, /^Ann's Agent can shop for you now\./);
    check(`${label}: a connected agent texts its owner by itself, and nobody else`, !photon.textsTo(BEN).join().includes("Ann's Agent"));
    await start.getByText("Connect your shopping agent - done").waitFor();
    await look(start, `${label}-ann-5-start-agent`);
    await page.goto(`${app.consoleUrl}/connections`);
    for (const name of app.front === null ? [] : ["Claude", "ChatGPT"]) {
      await page.getByText(name, { exact: true }).click();
      await look(page, `${label}-connections-${name}`);
    }
    await look(page, `${label}-connections`);
    check(`${label}: an app that needs a program on this computer is not offered`, (await page.getByText("Claude Desktop").count()) === 0);
    check(`${label}: apps that run elsewhere are offered when they can reach it`, (await page.getByText("ChatGPT", { exact: true }).count()) === (app.front === null ? 0 : 1));

    // Another app says that it is the same agent, from somewhere else.
    const copy = new AgentApp("Ann's Agent", await freePort());
    const again = await page.context().newPage();
    await again.goto((await askToConnect(app, "Ann's Agent", copy)).address);
    await again.getByRole("radio", { name: /^Yes, it is Ann's Agent/ }).check();
    await nextSent(again, turnAway);
    await again.getByRole("button", { name: "Connect", exact: true }).click();
    await again.getByText(TOO_MUCH_AT_ONCE).waitFor();
    check(`${label}: a refused answer to an app keeps what was chosen`, (await again.getByRole("radio", { name: /^Yes, it is Ann's Agent/ }).isChecked()) && (await again.getByLabel("Name for this agent").count()) === 0);
    await again.getByRole("button", { name: "Do not connect" }).click();
    await again.waitForURL((url) => url.href.startsWith(copy.redirectUrl) && url.searchParams.get("error") === "access_denied");
    check(`${label}: a no leads back to the app too`, true);
    copy.close();
    await again.close();

    await page.getByRole("button", { name: "Connect Shop" }).click();
    await page.waitForURL(`${app.consoleUrl}/connections/shop`);
    await page.getByText(ADDRESS.street_address).waitFor({ timeout: 20_000 });
    await start.getByText("Everything is connected.").waitFor();
    await look(start, `${label}-ann-5-start-ready`);

    const id = await ask(tools, "wool socks");
    await until(photon, ANN, /Buy it\? Reply YES or NO\.$/);
    await start.getByRole("heading", { name: "1 purchase is waiting for you" }).waitFor();
    check(`${label}: the start page follows what happens elsewhere`, true);
    await start.close();
    await ben.page.goto(`${app.consoleUrl}/purchases/${id}`);
    const seen = await ben.page.content();
    // The browser reports the missing page as an error, which here is what should happen.
    check(`${label}: the other's purchase does not exist for them`, ben.problems.splice(0).every((problem) => problem.includes("404")));
    check(`${label}: one of them finds nothing of the other's`, !seen.includes(ADDRESS.street_address) && !seen.includes("Merino"));
    await ben.page.goto(`${app.consoleUrl}/connections`);
    check(`${label}: not even their agents`, (await ben.page.getByText("Ann's Agent").count()) === 0);
    photon.receive("YES", { from: BEN });
    await until(photon, BEN, /There is nothing to answer right now/);
    photon.receive("YES", { from: ANN });
    await until(photon, ANN, /^Done with play money: "Merino Wool Socks/);
    await settle(tools, id, ["confirmed"]);
    check(`${label}: a YES counts for whoever sent it`, true);
    await answeredByOwnAgent(page, app, photon, ANN, label);

    await page.goto(`${app.consoleUrl}/texts`);
    await page.getByText(/^BrowserNet: Done with play money/).waitFor();
    await look(page, `${label}-texts`);
    await nextSent(page, (route) => route.abort("connectionrefused"));
    await page.getByLabel("Your text").fill("a blue mug");
    await page.getByRole("button", { name: "Send" }).click();
    await page.getByText("your text may or may not have been sent").waitFor();
    check(`${label}: a text that gets lost is still there to send again`, (await page.getByLabel("Your text").inputValue()) === "a blue mug");
    check(`${label}: the phone that somebody signs in with stays connected`, (await page.getByRole("button", { name: /Disconnect/ }).count()) === 0 && !(await page.getByRole("log").innerText()).includes("your BrowserNet code"));
    await page.goto(`${app.consoleUrl}/account`);
    await page.getByRole("heading", { name: "Your account" }).waitFor();
    await page.waitForLoadState("networkidle");
    await look(page, `${label}-account`);
    check(`${label}: times are the ones on the owner's own clock`, saysNow(await page.locator(".sessions").innerText(), SESSION_ZONE), await page.locator(".sessions").innerText());
    await ben.page.goto(`${app.consoleUrl}/account`);
    await look(ben.page, `${label}-ben-account`);
    await early.page.context().addCookies(await ben.page.context().cookies());
    await early.page.goto(`${app.consoleUrl}/account`);
    check(`${label}: nothing is deleted before the page can ask`, (await early.page.getByRole("button", { name: "Delete my account" }).isDisabled()) && (await early.page.locator("noscript p").isVisible()));
    await early.page.getByRole("button", { name: "Sign out", exact: true }).click();
    await early.page.getByRole("heading", { name: "Sign in with your phone" }).waitFor();
    // That was his session, so his page finds out as well. The answer that tells it counts as an error in the browser.
    await ben.page.getByRole("heading", { name: "Sign in with your phone" }).waitFor();
    check(`${label}: the account page follows what happens elsewhere`, ben.problems.splice(0).every((problem) => problem.includes("401")));
    await ben.page.getByLabel("Your phone number").fill(BEN);
    await ben.page.getByRole("button", { name: "Continue" }).click();
    await ben.page.getByRole("heading", { name: "Enter your code" }).waitFor();
    await ben.page.getByLabel("The code").fill(CODE.exec(await until(photon, BEN, CODE))?.[1] ?? "");
    await ben.page.getByRole("button", { name: "Sign in" }).click();
    await ben.page.getByRole("heading", { name: "Your account" }).waitFor();

    if (app.front !== null) await onlyByText(browser, app, photon, BEN, label);

    // A page that is open somewhere else notices that it was signed out.
    const second = await page.context().newPage();
    await second.goto(`${app.consoleUrl}/texts`);
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.getByRole("heading", { name: "Sign in with your phone" }).waitFor();
    await second.getByRole("heading", { name: "Sign in with your phone" }).waitFor();
    check(`${label}: signing out holds for every window`, second.url() === `${app.consoleUrl}/sign-in?next=%2Ftexts`);
    await second.close();
    await page.goto(`${app.consoleUrl}/purchases/${id}`);
    await page.getByLabel("Your phone number").fill("(415) 555-0111");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByLabel("The code").fill(CODE.exec(await until(photon, ANN, CODE))?.[1] ?? "");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("heading", { name: /Merino|play money/i }).first().waitFor();
    check(`${label}: signing in again leads to the page that they wanted`, page.url() === `${app.consoleUrl}/purchases/${id}`);

    // The approval gets there, and its answer is lost on the way back.
    const unheard = await ask(tools, "merino socks");
    await page.goto(`${app.consoleUrl}/purchases/${unheard}`);
    await nextSent(page, turnAway);
    await page.getByRole("button", { name: /^Approve/ }).click();
    await page.getByText(TOO_MUCH_AT_ONCE).waitFor();
    await nextSent(page, (route) => route.abort("connectionrefused"));
    await page.getByRole("button", { name: "Decline" }).click();
    await page.getByText("may or may not have been recorded").waitFor();
    check(`${label}: what is said is about the button that was pressed last`, (await page.getByText(TOO_MUCH_AT_ONCE).count()) === 0);
    let answered = 0;
    await nextSent(page, async (route) => {
      const request = route.request();
      const headers = Object.entries(await request.allHeaders()).filter(([name]) => !name.startsWith(":") && name !== "content-length");
      answered = (await (app.front?.fetch ?? fetch)(request.url(), { method: "POST", headers, body: new Uint8Array(request.postDataBuffer() ?? []) })).status;
      await route.abort("connectionreset");
    });
    await page.getByRole("button", { name: /^Approve/ }).click();
    await page.getByText("your approval may or may not have been recorded").waitFor();
    check(`${label}: a lost answer to an approval is not taken for a no`, answered === 200 && (await page.getByText("could not be shown").count()) === 0, String(answered));
    await settle(tools, unheard, ["confirmed"]);
    await page.getByRole("heading", { name: /play money/i }).first().waitFor();
    check(`${label}: the page then finds out by itself`, (await page.getByRole("button", { name: /^Approve/ }).count()) === 0);
    check(`${label}: only the lost answers count as errors`, ann.problems.splice(0).every((problem) => /ERR_CONNECTION_(?:RESET|REFUSED)|status of 429/.test(problem)));

    // Somebody else keeps asking for codes for this phone.
    for (let asked = 0; asked < 6; asked += 1) await fetch(`${app.apiUrl}/v1/phone-sign-ins`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ phone: ANN }) });
    const other = await newPage(browser, app);
    await other.page.goto(`${app.consoleUrl}/sign-in`);
    await other.page.getByLabel("Your phone number").fill(ANN);
    await other.page.keyboard.press("Enter");
    await other.page.getByRole("heading", { name: "Ask for your code by text" }).waitFor();
    await look(other.page, `${label}-ann-6-ask-by-text`);
    const wanted = await other.page.getByText(/^CODE \d{4}$/).innerText();
    const codesBefore = photon.textsTo(ANN).length;
    photon.receive(wanted, { from: ANN });
    await other.page.getByRole("heading", { name: "Enter your code" }).waitFor();
    for (const deadline = Date.now() + 10_000; photon.textsTo(ANN).length === codesBefore && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 50));
    await other.page.getByLabel("The code").fill(CODE.exec(photon.textsTo(ANN).at(-1) ?? "")?.[1] ?? "");
    await other.page.keyboard.press("Enter");
    await other.page.getByRole("link", { name: "Account" }).waitFor();
    check(`${label}: nobody can be kept out by somebody who knows their number`, other.problems.length === 0, other.problems.join(" | "));

    await ben.page.getByRole("button", { name: "Delete my account" }).click();
    await ben.page.getByText("Your account is deleted").waitFor();
    await look(ben.page, `${label}-deleted`);
    check(`${label}: a deleted account gives its place at the phone service back`, photon.seats.map(({ handle }) => handle).join() === ANN);
    check(`${label}: the store never gets an order`, !shop.received.some(({ tool }) => tool === "complete_checkout"));
    check(`${label}: no page and no answer contains a session`, leaks.length === 0, leaks.join());
    check(`${label}: no errors in the browser`, [...ann.problems, ...ben.problems].length === 0, [...ann.problems, ...ben.problems].join(" | "));
  } finally {
    await close();
    agent.close();
  }
}

/** What a BrowserNet on the internet lets nobody do from outside. */
async function outside(browser: Browser, app: App): Promise<void> {
  if (app.front === null) throw new Error("This one is not on the internet");
  const { url, fetch: ask } = app.front;
  const json = { "content-type": "application/json" };
  const answers = await Promise.all([
    ask(`${url}/v1/invitations`, { method: "POST" }),
    ask(`${url}/v1/phone-sign-ins`, { method: "POST", headers: json, body: JSON.stringify({ phone: "+14155550144" }) }),
    ask(`${url}/v1/app`, { headers: { authorization: "Bearer bn_session_x" } }),
  ]);
  check("internet: only the console and the way for agents are there from outside", (await Promise.all(answers.map((answer) => answer.text()))).every((text, i) => !text.includes('"error"') && [303, 403].includes(answers[i]?.status ?? 0)), answers.map(({ status }) => status).join());
  check("internet: a page elsewhere cannot send anything", (await ask(`${url}/sign-in`, { method: "POST", headers: { origin: "https://evil.test" }, body: "x" })).status === 403);
  check("internet: whoever watches over it hears that it is up", (await ask(`${url}/healthz`)).status === 200);
  const status = await ask(`${url}/status`);
  check("internet: and that everything else works too", status.status === 200, await status.text());
  check("internet: Next's service for pictures is off", (await ask(`${url}/_next/image?url=%2Ficon.svg&w=64&q=75`)).status === 404);
  const { page } = await newPage(browser, app);
  const answer = await page.goto(`${url}/account`);
  check("internet: browsers are told to stay with HTTPS", answer?.headers()["strict-transport-security"] === "max-age=31536000");
  await page.getByLabel("Your phone number").fill("+1 415 555 0144");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("heading", { name: "Enter your code" }).waitFor();
  const cookies = await page.context().cookies();
  check("internet: cookies only go over HTTPS", cookies.some(({ name }) => name === "browsernet_sign_in") && cookies.every(({ secure }) => secure), JSON.stringify(cookies.map(({ name, secure }) => ({ name, secure }))));
  await page.context().close();
}

/** Browsers and agents take either address for "localhost", so a stranger on one of them would get the owner's password. */
async function strangersCanListen({ local }: App): Promise<string[]> {
  const open: string[] = [];
  for (const { port } of local.map((address) => new URL(address))) {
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
const publicShop = await new FakeShop().start();
const [photon, publicPhoton] = [await startFakePhoton(), await startFakePhoton()];
const apps: App[] = [];
const browser = await chromium.launch({ channel: "chrome", headless: true, args: [`--host-resolver-rules=MAP ${PUBLIC_NAME} 127.0.0.1`] });
try {
  // One after the other, because the first may have to build the console.
  const liveApp = await startApp(async (port) => ({ kind: "live", port, shop: { url: shop.url, authUrl: shop.url, sitesSince: LONG_AGO } }), { shop: shop.registration.clientSecret });
  apps.push(liveApp);
  const practiceApp = await startApp(async (api) => ({ kind: "practice", ports: { api, sandbox: 0, payment: 0, rogue: 0 }, timeScale: 0.2 }));
  apps.push(practiceApp);
  const playApp = await startApp(async (port) => ({ kind: "live", playMoney: true, port, shop: { url: playShop.url, authUrl: playShop.url, sitesSince: LONG_AGO } }), { shop: playShop.registration.clientSecret });
  apps.push(playApp);
  const sharedApp = await startApp(async (port) => ({ kind: "shared", playMoney: true, port, photon: { projectId: PROJECT, apiKey: new Secret(""), baseUrl: photon.url, gapMs: 0 }, shop: { url: sharedShop.url, authUrl: sharedShop.url, sitesSince: LONG_AGO } }), { shop: sharedShop.registration.clientSecret, photon: PHOTON_KEY });
  apps.push(sharedApp);
  const publicApp = await startApp(async (port, internet) => ({ kind: "shared", internet, playMoney: true, port, photon: { projectId: PROJECT, apiKey: new Secret(""), baseUrl: publicPhoton.url, gapMs: 0 }, shop: { url: publicShop.url, authUrl: publicShop.url, sitesSince: LONG_AGO } }), { shop: publicShop.registration.clientSecret, photon: PHOTON_KEY }, true);
  apps.push(publicApp);
  await Promise.all([practice(browser, practiceApp), live(browser, liveApp, shop), play(browser, playApp, playShop), people(browser, sharedApp, sharedShop, photon, "people"), people(browser, publicApp, publicShop, publicPhoton, "internet"), outside(browser, publicApp)]);
  await Promise.all(apps.filter((app) => app !== sharedApp && app !== publicApp).map(checkFiles));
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
  await Promise.all([shop.stop(), playShop.stop(), sharedShop.stop(), publicShop.stop(), photon.close(), publicPhoton.close()]);
}

process.stdout.write(failures === 0 ? "\nAll checks passed.\n" : `\n${failures} failed.\n`);
process.exitCode = failures === 0 ? 0 : 1;
