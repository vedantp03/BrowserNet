import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { fetchWhole } from "@browsernet/contracts";
import { KEY } from "@browsernet/programs";
import { z } from "zod";

const TIMEOUT_MS = 20_000;
const SCOPE = "purchases texts";

const ClientSchema = z.object({ client_id: z.string().min(1) });
const TokensSchema = z.object({ access_token: z.string().regex(KEY), refresh_token: z.string().regex(KEY), expires_in: z.number() });
const ErrorSchema = z.object({ error: z.string() });

export interface Tokens {
  clientId: string;
  accessToken: string;
  refreshToken: string;
  /** In milliseconds. */
  expiresAt: number;
}

/** The owner has disconnected this agent, or has said no. The message is a full sentence. */
export class SignedOut extends Error {}

/** It did not answer, or not as it should. The message is a full sentence. */
export class Unreachable extends Error {}

const randomText = (): string => randomBytes(32).toString("base64url");

async function post(url: string, body: { json: unknown } | { form: Record<string, string> }, signal: AbortSignal): Promise<{ ok: boolean; answer: unknown }> {
  const isJson = "json" in body;
  const { ok, status, body: raw } = await fetchWhole(new URL(url), {
    method: "POST",
    headers: { accept: "application/json", "content-type": isJson ? "application/json" : "application/x-www-form-urlencoded" },
    body: isJson ? JSON.stringify(body.json) : new URLSearchParams(body.form).toString(),
    redirect: "error",
    signal,
    timeoutMs: TIMEOUT_MS,
  }).catch((error: unknown) => {
    signal.throwIfAborted();
    throw new Unreachable(`BrowserNet cannot be reached at ${new URL(url).origin}. Try again in a moment.`, { cause: error });
  });
  if (status === 429 || status >= 500) throw new Unreachable("BrowserNet cannot do that right now. Try again in a minute.");
  try {
    return { ok, answer: raw.length === 0 ? null : JSON.parse(raw.toString("utf8")) };
  } catch {
    return { ok: false, answer: null };
  }
}

function toTokens(clientId: string, answer: unknown, now: number): Tokens {
  const { access_token: accessToken, refresh_token: refreshToken, expires_in: seconds } = TokensSchema.parse(answer);
  return { clientId, accessToken, refreshToken, expiresAt: now + seconds * 1_000 };
}

/** Rejects with `SignedOut` when BrowserNet has ended this sign-in, and with any other error when it could not be asked. */
export async function refresh(url: string, { clientId, refreshToken }: Tokens, signal: AbortSignal): Promise<Tokens> {
  const { ok, answer } = await post(`${url}/oauth/token`, { form: { grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken } }, signal);
  const code = ErrorSchema.safeParse(answer).data?.error;
  if (code === "invalid_grant" || code === "invalid_client") throw new SignedOut("BrowserNet has ended this sign-in.");
  if (!ok) throw new Unreachable("BrowserNet did not renew this sign-in.");
  return toTokens(clientId, answer, Date.now());
}

export async function revoke(url: string, { refreshToken }: Tokens, signal: AbortSignal): Promise<void> {
  await post(`${url}/oauth/revoke`, { form: { token: refreshToken } }, signal);
}

const page = (title: string, text: string): string => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<style>body{font:1.05rem/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1.25rem;color:#1c1c1a;background:#fbfaf7}h1{font-size:1.5rem}@media(prefers-color-scheme:dark){body{color:#ecebe6;background:#171715}}</style>
<h1>${title}</h1><p>${text}</p></html>`;

export interface SignInOptions {
  /** Of BrowserNet, without a path. */
  url: string;
  /** How the owner sees this agent. */
  appName: string;
  /** Shows the owner the page where they decide. */
  show: (address: string) => void;
  /** Resolves with the address that the browser ended on, when that is on another device and cannot get here. `isAgain` when the last one was no such address. */
  pasted: (signal: AbortSignal, isAgain: boolean) => Promise<string>;
  signal: AbortSignal;
}

/** Asks the owner in their browser, as OAuth wants it for programs like this one. */
export async function signIn({ url, appName, show, pasted, signal }: SignInOptions): Promise<Tokens> {
  const state = randomText();
  const verifier = randomText();
  let arrive: (query: URLSearchParams) => void = () => undefined;
  const arrived = new Promise<URLSearchParams>((resolve) => (arrive = resolve));
  /** Anything else that comes to this port, such as a page that guesses, is not an answer. */
  const isAnswer = (query: URLSearchParams): boolean => query.get("state") === state && query.get("iss") === url && (query.has("code") || query.has("error"));

  const server = createServer((request, response) => {
    const target = URL.parse(request.url ?? "", "http://127.0.0.1");
    const isDone = target !== null && target.pathname === "/done" && isAnswer(target.searchParams);
    const [title, text] = !isDone ? ["Nothing here", "This page belongs to a sign-in that is over."] : target.searchParams.has("code") ? ["Connected", "You can close this page. From now on, everything happens in your texts."] : ["Not connected", "You can close this page. Nothing was changed."];
    response.writeHead(isDone ? 200 : 404, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", connection: "close" }).end(page(title, text));
    if (isDone) arrive(target.searchParams);
  });
  const over = new AbortController();
  const both = AbortSignal.any([signal, over.signal]);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("There is no port for the sign-in");
    const redirectUri = `http://127.0.0.1:${address.port}/done`;

    const registered = await post(`${url}/oauth/register`, { json: { client_name: appName, redirect_uris: [redirectUri], token_endpoint_auth_method: "none" } }, signal);
    if (!registered.ok) throw new Unreachable(`There is no BrowserNet at ${url} that this program can sign in to.`);
    const { client_id: clientId } = ClientSchema.parse(registered.answer);
    const ask = new URL(`${url}/oauth/authorize`);
    ask.search = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: SCOPE, state, resource: `${url}/mcp`, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }).toString();
    show(ask.href);

    const typed = (async () => {
      for (let isAgain = false; ; isAgain = true) {
        const query = URL.parse((await pasted(both, isAgain)).trim())?.searchParams;
        if (query !== undefined && isAnswer(query)) return query;
      }
    })();
    const stopped = new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    const query = await Promise.race([arrived, typed, stopped]);
    const code = query.get("code");
    if (code === null) throw new SignedOut("You have not connected it, so nothing was changed.");
    const { ok, answer } = await post(`${url}/oauth/token`, { form: { grant_type: "authorization_code", client_id: clientId, code, redirect_uri: redirectUri, code_verifier: verifier, resource: `${url}/mcp` } }, signal);
    if (!ok) throw new SignedOut("The sign-in took too long. Start again.");
    return toTokens(clientId, answer, Date.now());
  } finally {
    over.abort();
    server.close();
  }
}
