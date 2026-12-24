import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, request as httpRequest, type ServerResponse } from "node:http";
import { type AddressInfo, isIPv4, isIPv6 } from "node:net";
import { pipeline } from "node:stream";
import { TOO_MUCH_AT_ONCE } from "@browsernet/contracts/entrance";
import { personIn } from "./agents.ts";
import { bearerOf } from "./auth.ts";
import { createLimits, type Limit } from "./limits.ts";

/** More than any form or message of an agent needs. The API takes no more either. */
const MAX_BODY_BYTES = 128 * 1024;
/** For the network in front, which starts a server anew that does not answer here. */
const HEALTH_PATH = "/healthz";
/** For something that watches from outside, and tells whoever runs BrowserNet. */
const STATUS_PATH = "/status";
/** It may take the database a moment, but whoever asks does not wait for ever. */
const STATUS_MS = 8_000;
/** Anybody can ask, so the answer is kept for a while. */
const STATUS_AGE_MS = 10_000;
const HEALTH_MS = 3_000;
const CLOSE_GRACE_MS = 1_000;

const DAY_MS = 24 * 60 * 60_000;
/** Of what everybody may cause in a day. One visitor with a script would otherwise close BrowserNet for all others. */
const SHARE_OF_ONE = 0.1;
/** How many of them are counted by themselves. When there are more, whoever was counted first is counted anew. */
const MAX_COUNTED = 10_000;
/** Longer than any agent waits for a text, and than any store takes. */
const IDLE_MS = 120_000;
/** What a request costs apart from its content, roughly. */
const OVERHEAD_BYTES = 1_000;

/** Between two neighbours only, so these do not go through. */
const FOR_NEIGHBOURS = /^(?:connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade|expect)$/;
/** What a visitor claims about the way it came, or what only Next's own parts tell each other. */
const CLAIMS = /^(?:forwarded|via|x-real-ip|x-forwarded-.*|fly-.*|x-middleware-.*)$/;

const FOR_AGENTS = /^\/(?:mcp$|agent\.mjs$|oauth\/|\.well-known\/)/;
const UNCHANGING = /^\/(?:_next\/static\/[\w./~-]+|icon\.svg)$/;
const SIGN_IN = /^\/sign-in(?:\/|$)/;

/** Agents whose key was good. When there are more, whoever was here longest ago is counted by address again. */
const MAX_KNOWN_AGENTS = 10_000;

/**
 * For one visitor, which can be a whole household or campus behind one address. So these are far above what
 * people need, and only keep one visitor from using up what everybody shares.
 */
export const LIMITS = {
  /** Pages, forms and agents. */
  all: { atOnce: 600, perMinute: 600 },
  /**
   * One agent whose key was good before, instead of its address. The servers of Claude and ChatGPT speak for
   * all of their users from a few addresses.
   */
  agent: { atOnce: 300, perMinute: 300 },
  /** Files that belong to the pages, and cost next to nothing. */
  unchanging: { atOnce: 3_000, perMinute: 3_000 },
  /** Agents that renew their sign-in, which nobody else at their address should keep from it. */
  renewing: { atOnce: 600, perMinute: 600 },
  /** Phone numbers and codes. */
  signIn: { atOnce: 60, perMinute: 10 },
  /** Everything else that is sent to the console, because Next can run an action from another page's address. */
  forms: { atOnce: 120, perMinute: 60 },
  /** Apps that introduce themselves or ask to be connected. */
  connect: { atOnce: 120, perMinute: 60 },
  /** The program for people's own computers. It is bigger than any page, and strangers could use up the day's traffic with it. */
  program: { atOnce: 20, perMinute: 5 },
} satisfies Record<string, Limit>;

export interface GateOptions {
  /** The only address that people and agents use. */
  publicUrl: string;
  port: number;
  host?: string;
  apiPort: number;
  consolePort: number;
  /** The header in which the network in front says who the visitor is. Null when there is nothing in front. */
  visitorHeader: string | null;
  /** What has to work besides the console and the way for agents, each under a name that anybody may read. */
  parts?: Record<string, () => boolean | Promise<boolean>>;
  /** What it may send in one day, in UTC. Whoever runs it pays for that, and strangers can cause it. Null for no limit. */
  maxDailyBytes?: number | null;
  /** A connection on which nothing moves for this long is ended. */
  idleMs?: number;
  clock?: () => number;
  /** Tells whoever runs it. */
  say?: (message: string) => void;
}

export interface Gate {
  port: number;
  close(): Promise<void>;
}

/** Whoever has IPv6 has at least 2^64 addresses, so those are counted by their network. */
export function visitorOf(address: string): string {
  const plain = address.trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, "").replace(/%.*$/, "");
  if (isIPv4(plain)) return plain;
  if (!isIPv6(plain)) return "unknown";
  const [head = "", tail] = plain.split("::");
  const before = head === "" ? [] : head.split(":");
  const after = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups = tail === undefined ? before : [...before, ...Array.from({ length: Math.max(0, 8 - before.length - after.length) }, () => "0"), ...after];
  const [a = "0", b = "0", c = "0", d = "0"] = groups;
  // A /56, which is what a household usually gets.
  return `${[a, b, c].map((group) => Number.parseInt(group, 16).toString(16)).join(":")}:${(Number.parseInt(d, 16) >> 8).toString(16)}`;
}

function passedOn(raw: string[], isDropped: (name: string) => boolean): string[] {
  const kept: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [name = "", value = ""] = [raw[i], raw[i + 1]];
    if (!FOR_NEIGHBOURS.test(name.toLowerCase()) && !isDropped(name.toLowerCase())) kept.push(name, value);
  }
  return kept;
}

const countOf = (raw: string[], wanted: string): number => raw.filter((name, i) => i % 2 === 0 && name.toLowerCase() === wanted).length;

/**
 * The one door to a BrowserNet on the internet. The console and the API only listen on the computer itself,
 * and this passes on what is for them: agents to `/mcp` and the sign-in for apps, everybody else to the
 * console. The rest of the API has no way in from outside.
 */
export async function openGate({ publicUrl, port, host = "0.0.0.0", apiPort, consolePort, visitorHeader, parts = {}, maxDailyBytes = null, idleMs = IDLE_MS, clock = Date.now, say = console.log }: GateOptions): Promise<Gate> {
  const { host: publicHost } = new URL(publicUrl);
  const limits = createLimits(LIMITS, clock);
  /** Fingerprints of their keys. */
  const knownAgents = new Set<string>();
  const sent = { day: 0, bytes: 0, isOver: false };
  /** The same for each visitor or agent. */
  const sentTo = new Map<string, number>();
  let status: { trouble: Promise<string[]>; at: number } | null = null;
  let isClosing = false;

  function refuse(incoming: IncomingMessage, response: ServerResponse, status: number, code: string, message: string, headers: Record<string, string> = {}): void {
    const path = pathOf(incoming);
    const isForAgents = FOR_AGENTS.test(path);
    const oauthError = status === 429 || status >= 500 ? "temporarily_unavailable" : "invalid_request";
    const body = path.startsWith("/oauth/") ? JSON.stringify({ error: oauthError, error_description: message }) : isForAgents ? JSON.stringify({ error: { code, message } }) : `${message}\n`;
    // Without a charset, because Next only shows a form the reason when the type is exactly this.
    response.writeHead(status, { "content-type": isForAgents ? "application/json; charset=utf-8" : "text/plain", "cache-control": "no-store", "x-content-type-options": "nosniff", ...(isClosing && { connection: "close" }), ...headers });
    response.end(body);
    // What still comes is not kept, and the connection can go on.
    incoming.resume();
  }

  /** Whether this one may not have any more today. */
  const hasHadItsShare = (whose: string): boolean => maxDailyBytes !== null && (sentTo.get(whose) ?? 0) > maxDailyBytes * SHARE_OF_ONE;

  function count(bytes: number, whose: string): void {
    const day = Math.floor(clock() / DAY_MS);
    if (day !== sent.day) {
      Object.assign(sent, { day, bytes: 0, isOver: false });
      sentTo.clear();
    }
    sent.bytes += bytes;
    if (!sentTo.has(whose) && sentTo.size >= MAX_COUNTED) for (const [first] of sentTo) if (sentTo.delete(first)) break;
    sentTo.set(whose, (sentTo.get(whose) ?? 0) + bytes);
    if (sent.isOver || maxDailyBytes === null || sent.bytes <= maxDailyBytes) return;
    sent.isOver = true;
    say(`BrowserNet has sent ${Math.round(maxDailyBytes / 1_000_000)} MB today, which is all that BROWSERNET_MAX_DAILY_MB allows. Its pages and its way for agents are closed until midnight UTC. Texts still work.`);
  }

  const pathOf = (incoming: IncomingMessage): string => (incoming.url ?? "").split("?", 1)[0] ?? "";

  const isUp = (address: string): Promise<boolean> =>
    fetch(address, { signal: AbortSignal.timeout(HEALTH_MS), redirect: "manual" }).then(
      async (answer) => {
        await answer.body?.cancel();
        return answer.status === 200;
      },
      () => false,
    );
  const neighbours = { agents: () => isUp(`http://127.0.0.1:${apiPort}/healthz`), pages: () => isUp(`http://127.0.0.1:${consolePort}/icon.svg`) };
  const json = { "content-type": "application/json", "cache-control": "no-store" };

  async function health(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const [api, console] = await Promise.all([neighbours.agents(), neighbours.pages()]);
    if (api && console && !isClosing) response.writeHead(200, json).end('{"ok":true}');
    else refuse(incoming, response, 503, "UNAVAILABLE", "BrowserNet is not ready");
  }

  /** The names of what does not work. */
  async function findTrouble(): Promise<string[]> {
    const works = async (check: () => boolean | Promise<boolean>): Promise<boolean> => {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<boolean>((resolve) => void (timer = setTimeout(resolve, STATUS_MS, false)));
      return Promise.race([(async () => check())().catch(() => false), late]).finally(() => clearTimeout(timer));
    };
    const all = await Promise.all(Object.entries({ ...neighbours, ...parts }).map(async ([name, check]) => ((await works(check)) ? [] : [name])));
    return all.flat();
  }

  async function tellStatus(response: ServerResponse): Promise<void> {
    if (status === null || clock() - status.at >= STATUS_AGE_MS) status = { trouble: findTrouble(), at: clock() };
    const trouble = await status.trouble;
    response.writeHead(trouble.length === 0 ? 200 : 503, json).end(JSON.stringify(trouble.length === 0 ? { ok: true } : { ok: false, trouble }));
  }

  function handle(incoming: IncomingMessage, response: ServerResponse): void {
    const path = pathOf(incoming);
    const { method = "GET", headers, rawHeaders } = incoming;
    // Asked by the network in front, which uses names of its own.
    if (path === HEALTH_PATH) return void health(incoming, response);
    if (countOf(rawHeaders, "host") !== 1 || headers.host?.toLowerCase().replace(/:443$/, "") !== publicHost) return refuse(incoming, response, 421, "MISDIRECTED_REQUEST", `BrowserNet is at ${publicUrl}`);
    if (!path.startsWith("/")) return refuse(incoming, response, 400, "INVALID_REQUEST", "This is no address of a page");
    // Each page has one spelling, or the limits below would not see which one is meant.
    if (!URL.canParse(`http://x${path}`) || new URL(`http://x${path}`).pathname !== path || (FOR_AGENTS.test(path) && path.includes("%"))) return refuse(incoming, response, 400, "INVALID_REQUEST", "This is no address of a page");

    const claimed = visitorHeader === null ? incoming.socket.remoteAddress : headers[visitorHeader];
    const visitor = visitorOf(typeof claimed === "string" ? claimed : "");
    const reads = method === "GET" || method === "HEAD";
    const key = path === "/mcp" ? bearerOf(headers.authorization) : null;
    const agent = key === null ? null : createHash("sha256").update(key).digest("base64url");
    // A key that was good names whose it is, and all of their agents count together. Anybody can have a great many.
    const known = agent !== null && knownAgents.has(agent) ? (personIn(key ?? "") ?? agent) : null;
    const whose = known === null ? `visitor ${visitor}` : `agent ${known}`;
    count(OVERHEAD_BYTES, whose);
    const tomorrow = { "retry-after": String(Math.ceil((DAY_MS - (clock() % DAY_MS)) / 1_000)) };
    if (sent.isOver) return refuse(incoming, response, 503, "UNAVAILABLE", "BrowserNet has sent as much as it may today. Texts still work, and everything else does again tomorrow.", tomorrow);
    if (hasHadItsShare(whose)) return refuse(incoming, response, 429, "RATE_LIMITED", "BrowserNet has sent you as much as one visitor may get in a day. Texts still work, and everything else does again tomorrow.", tomorrow);

    const kind = UNCHANGING.test(path) ? "unchanging" : path === "/oauth/token" ? "renewing" : "all";
    const special = path === "/oauth/register" || path === "/oauth/authorize" ? "connect" : path === "/agent.mjs" ? "program" : reads || FOR_AGENTS.test(path) ? null : SIGN_IN.test(path) ? "signIn" : "forms";
    const wait = known !== null ? limits.take("agent", known) : (limits.take(kind, visitor) ?? (special && limits.take(special, visitor)));
    if (wait !== null) return refuse(incoming, response, 429, "RATE_LIMITED", TOO_MUCH_AT_ONCE, { "retry-after": String(wait) });

    if (path === STATUS_PATH && reads) return void tellStatus(response);

    const tooLong = (): void => refuse(incoming, response, 413, "INVALID_REQUEST", "That is more than BrowserNet takes", { connection: "close" });
    if (Number(headers["content-length"] ?? 0) > MAX_BODY_BYTES) return tooLong();
    if (reads) {
      incoming.resume();
      return passOn(incoming, response, null, agent, whose);
    }
    // All of it first, so that nobody inside waits for a visitor that is slow.
    const chunks: Buffer[] = [];
    let size = 0;
    incoming.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) return void chunks.push(chunk);
      chunks.length = 0;
      if (!response.headersSent) tooLong();
    });
    incoming.on("end", () => size <= MAX_BODY_BYTES && passOn(incoming, response, Buffer.concat(chunks), agent, whose));
    incoming.on("error", () => response.destroy());
  }

  function meet(agent: string, status: number): void {
    if (status === 401) knownAgents.delete(agent);
    if (status !== 200 && status !== 202) return;
    knownAgents.delete(agent);
    knownAgents.add(agent);
    const [oldest] = knownAgents;
    if (oldest !== undefined && knownAgents.size > MAX_KNOWN_AGENTS) knownAgents.delete(oldest);
  }

  function passOn(incoming: IncomingMessage, response: ServerResponse, body: Buffer | null, agent: string | null, whose: string): void {
    // A new connection each time. One that is kept can end just when it is used again, and a form must not be sent twice.
    const outgoing = httpRequest({
      host: "127.0.0.1",
      port: FOR_AGENTS.test(pathOf(incoming)) ? apiPort : consolePort,
      method: incoming.method,
      path: incoming.url,
      agent: false,
      headers: [...passedOn(incoming.rawHeaders, (name) => name === "content-length" || CLAIMS.test(name)), "X-Forwarded-Proto", "https", ...(body === null ? [] : ["Content-Length", String(body.length)])],
    });
    outgoing.on("response", (answer) => {
      if (agent !== null) meet(agent, answer.statusCode ?? 502);
      response.writeHead(answer.statusCode ?? 502, [...passedOn(answer.rawHeaders, () => false), "Strict-Transport-Security", "max-age=31536000", ...(isClosing ? ["Connection", "close"] : [])]);
      answer.on("data", (chunk: Buffer) => count(chunk.length, whose));
      pipeline(answer, response, () => undefined);
    });
    outgoing.on("error", () => {
      if (response.headersSent) response.destroy();
      else if (!response.destroyed) refuse(incoming, response, 502, "UNAVAILABLE", "BrowserNet is not answering. Try again in a minute.");
    });
    // A visitor that leaves ends the other side too, so that nothing waits on its behalf.
    response.once("close", () => outgoing.destroy());
    outgoing.end(body ?? undefined);
  }

  const server = createServer({ headersTimeout: 15_000, requestTimeout: 30_000, keepAliveTimeout: 65_000 }, handle);
  // Whoever stops reading would otherwise keep a connection and what is meant for it for ever.
  server.timeout = idleMs;
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error) => reject("code" in error && error.code === "EADDRINUSE" ? new Error(`Another program already uses port ${port}. Set another one as BROWSERNET_PUBLIC_PORT`, { cause: error }) : error));
    server.listen({ port, host }, () => {
      server.removeAllListeners("error");
      resolve();
    });
  });
  // It listens on a port, so the address is never a name or null.
  const { port: opened } = server.address() as AddressInfo;

  return {
    port: opened,
    async close() {
      isClosing = true;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS).unref();
      await closed;
    },
  };
}
