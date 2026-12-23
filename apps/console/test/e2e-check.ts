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
import { CONSOLE_USER, consolePassword } from "@browsernet/contracts/console-key";
import { type Browser, chromium, type Page } from "playwright";
import { z } from "zod";
import type { RunOptions } from "../../api/src/run.ts";
import { ADDRESS, FakeShop, KEY, STORE } from "../../../packages/shop/test/fake-shop.ts";
import { freePort } from "./ports.ts";

const RUN_APP = fileURLToPath(new URL("run-app.ts", import.meta.url));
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

async function startApp(makeMode: (apiPort: number) => Promise<RunOptions["mode"]>, ...more: string[]): Promise<App> {
  const [apiPort, consolePort, dataDir] = [await freePort(), await freePort(), await mkdtemp(join(tmpdir(), "browsernet-e2e-"))];
  const options: RunOptions = { dataDir, consolePort, openBrowser: false, mode: await makeMode(apiPort) };
  // A token that belongs to some other BrowserNet must not get in the way.
  const child: ChildProcess = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), RUN_APP, JSON.stringify(options), ...more], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BROWSERNET_OWNER_TOKEN: "from-another-browsernet" } });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  let output = "";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`BrowserNet did not start in time:\n${output}`)), READY_MS);
    const read = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (!output.includes("Credentials: ")) return;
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

async function newPage(browser: Browser, { password }: App): Promise<{ page: Page; problems: string[] }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, httpCredentials: { username: CONSOLE_USER, password } });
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
    await page.screenshot({ path: "/tmp/browsernet-console/e2e-hold.png", fullPage: true });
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
    await page.screenshot({ path: "/tmp/browsernet-console/e2e-texts-asked.png", fullPage: true });
    await page.getByLabel("Your text").fill("yes");
    await page.keyboard.press("Enter");
    await page.getByText(/Only pay if the page shows/).nth(1).waitFor({ timeout: 20_000 });
    await page.screenshot({ path: "/tmp/browsernet-console/e2e-texts.png", fullPage: true });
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
  await page.screenshot({ path: "/tmp/browsernet-console/e2e-play.png", fullPage: true });
  check("play: nobody gets the store's payment page", !(await page.content()).includes(KEY));
  await page.goto(app.consoleUrl);
  await page.getByText("Done with play money").waitFor();
  check("play: the store never gets an order", !shop.received.some(({ tool }) => tool === "complete_checkout"));
  check("play: it is kept apart from real purchases", (await readdir(app.dataDir)).includes("play-db") && !(await readdir(app.dataDir)).includes("live-db"));
  check("play: no errors in the browser", problems.length === 0, problems.join(" | "));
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
const apps: App[] = [];
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  // One after the other, because the first may have to build the console.
  const liveApp = await startApp(async (port) => ({ kind: "live", port, shop: { url: shop.url, authUrl: shop.url } }), shop.registration.clientSecret);
  apps.push(liveApp);
  const practiceApp = await startApp(async (api) => ({ kind: "practice", ports: { api, sandbox: 0, payment: 0, rogue: 0 }, timeScale: 0.2 }));
  apps.push(practiceApp);
  const playApp = await startApp(async (port) => ({ kind: "live", playMoney: true, port, shop: { url: playShop.url, authUrl: playShop.url } }), playShop.registration.clientSecret);
  apps.push(playApp);
  await Promise.all([practice(browser, practiceApp), live(browser, liveApp, shop), play(browser, playApp, playShop)]);
  await Promise.all(apps.map(checkFiles));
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
  await Promise.all([shop.stop(), playShop.stop()]);
}

process.stdout.write(failures === 0 ? "\nAll checks passed.\n" : `\n${failures} failed.\n`);
process.exitCode = failures === 0 ? 0 : 1;
