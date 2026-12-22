import { BROWSERNET_USER_AGENT, type StoreAccount, type StoreAccountStatus } from "@browsernet/contracts";
import { z } from "zod";
import { AddressSchema, describeAddress, type Destination } from "./checkout.ts";
import { ShopError, wait, type ShopClient } from "./client.ts";
import type { DeliveryAccount } from "./route.ts";
import { webUrl } from "./text.ts";

/**
 * Shop's public client for "a shopper's own agent or a prototype", as its documentation puts it. A hosted
 * BrowserNet that strangers sign in to needs its own Agent Identity instead.
 */
const CLIENT_ID = "5c733ab2-1903-400a-891e-7ba20c09e2a3";
const AUTH_URL = "https://accounts.shop.app";
const RESOURCE = "https://mcp.shop.com";
const TIMEOUT_MS = 20_000;
/** How long an answer about the account may be shown again. Quotes always ask anew. */
const PROFILE_FRESH_MS = 60_000;
/** A page that shows the status waits this long for Shop, and does not ask again right after a failure. */
const STATUS_PATIENCE_MS = 5_000;
const STATUS_RETRY_MS = 15_000;

const SavedSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("connected"), accessToken: z.string().min(1), connectedAt: z.iso.datetime(), expiresAt: z.iso.datetime().nullable() }),
  z.object({ state: z.literal("expired"), connectedAt: z.iso.datetime() }),
]);
type Saved = z.infer<typeof SavedSchema>;

/** Keeps the sign-in between runs. It holds a token, so it must be private to the user. */
export interface SecretStore {
  load(): Promise<unknown>;
  save(value: unknown): Promise<void>;
  clear(): Promise<void>;
}

const DeviceSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().max(40).optional(),
  verification_uri: z.url(),
  verification_uri_complete: z.url().optional(),
  expires_in: z.number().positive(),
  interval: z.number().positive().optional(),
});
const TokenSchema = z.object({ access_token: z.string().min(1).max(8_192), expires_in: z.number().positive().optional() });
const OAuthErrorSchema = z.object({ error: z.string() });

const AccountSchema = z.object({
  addresses: z.array(AddressSchema.extend({ id: z.string().min(1) })).nullish(),
  preferred_address_id: z.string().nullish(),
  links: z.unknown().optional(),
});

/** The shape of `links` is not documented: a list of `{ type, url }`, or an object of addresses by name. */
function manageLink(links: unknown): string | null {
  const list = z.array(z.object({ type: z.string(), url: z.string() })).safeParse(links);
  if (list.success) return webUrl(list.data.find(({ type }) => type === "manage_connection")?.url);
  const named = z.object({ manage_connection: z.union([z.string(), z.object({ url: z.string() })]) }).safeParse(links);
  if (!named.success) return null;
  const link = named.data.manage_connection;
  return webUrl(typeof link === "string" ? link : link.url);
}

interface Profile {
  delivery: { destination: Destination; text: string } | null;
  manageUrl: string | null;
  at: number;
}

export interface ShopAccountOptions {
  client: ShopClient;
  secrets: SecretStore;
  fetch?: typeof fetch;
  authUrl?: string;
  clock?: () => number;
}

export interface ShopAccount extends StoreAccount, DeliveryAccount {
  close(): Promise<void>;
}

export function createShopAccount({ client, secrets, fetch: send = fetch, authUrl = AUTH_URL, clock = Date.now }: ShopAccountOptions): ShopAccount {
  let saved: Promise<Saved | null> | null = null;
  let profile: Profile | null = null;
  let problem: string | null = null;
  let unansweredAt = Number.NEGATIVE_INFINITY;
  let pending: { signIn: NonNullable<StoreAccountStatus["signIn"]>; stop: AbortController; done: Promise<void> } | null = null;
  let connecting: { done: Promise<void>; stop: AbortController } | null = null;
  const closing = new AbortController();

  async function current(): Promise<Saved | null> {
    saved ??= secrets.load().then((value) => SavedSchema.safeParse(value).data ?? null);
    try {
      return await saved;
    } catch (error) {
      // Read again next time, because the reason may be gone by then.
      saved = null;
      throw error;
    }
  }

  async function keep(next: Saved | null): Promise<void> {
    saved = Promise.resolve(next);
    profile = null;
    if (next === null) await secrets.clear();
    else await secrets.save(next);
  }

  /** Answers are only ever described by their status and OAuth error code, because the rest is secret. */
  async function post(path: string, form: Record<string, string>, signal: AbortSignal): Promise<{ status: number; body: unknown }> {
    try {
      const response = await send(new URL(path, authUrl), {
        method: "POST",
        redirect: "error",
        headers: { accept: "application/json", "user-agent": BROWSERNET_USER_AGENT },
        body: new URLSearchParams({ client_id: CLIENT_ID, ...form }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      const text = await response.text();
      let body: unknown = null;
      try {
        body = JSON.parse(text);
      } catch {
        // An answer without JSON is judged by its status alone.
      }
      return { status: response.status, body };
    } catch {
      signal.throwIfAborted();
      return { status: 0, body: null };
    }
  }

  /** Asks for the token until the owner has decided on Shop's page, or the code has expired. */
  async function awaitApproval(deviceCode: string, intervalMs: number, deadline: number, signal: AbortSignal): Promise<void> {
    let interval = intervalMs;
    while (clock() < deadline) {
      await wait(interval, signal);
      const { status, body } = await post("/oauth/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode }, signal);
      const token = TokenSchema.safeParse(body);
      if (status === 200 && token.success) {
        const now = clock();
        const { access_token: accessToken, expires_in: seconds } = token.data;
        problem = null;
        await keep({ state: "connected", accessToken, connectedAt: new Date(now).toISOString(), expiresAt: seconds === undefined ? null : new Date(now + seconds * 1_000).toISOString() });
        return;
      }
      const error = OAuthErrorSchema.safeParse(body).data?.error;
      // RFC 8628: a slow_down lasts for the rest of the flow, and a lost answer is no decision.
      if (error === "slow_down" || status === 429) interval += 5_000;
      else if (error !== "authorization_pending" && status !== 0 && status < 500) {
        problem = error === "access_denied" ? "The connection was declined on Shop's page." : error === "expired_token" ? "The code expired before it was approved." : "Shop did not complete the sign-in.";
        return;
      }
    }
    problem = "The code expired before it was approved.";
  }

  async function token(): Promise<string | undefined> {
    const sign = await current();
    if (sign?.state !== "connected") return undefined;
    if (sign.expiresAt !== null && Date.parse(sign.expiresAt) <= clock()) {
      await expire(sign);
      return undefined;
    }
    return sign.accessToken;
  }

  const expire = ({ connectedAt }: Saved): Promise<void> => keep({ state: "expired", connectedAt });

  async function rejected(refused: string): Promise<void> {
    const sign = await current();
    // A newer sign-in may have replaced the refused one in the meantime.
    if (sign?.state === "connected" && sign.accessToken === refused) await expire(sign);
  }

  /** Null when nobody is signed in. Throws ShopError when Shop cannot say. */
  async function readProfile(signal: AbortSignal): Promise<Profile | null> {
    const accessToken = await token();
    if (accessToken === undefined) return null;
    let answer: unknown;
    try {
      answer = await client.call("get_account", {}, { signal, token: accessToken });
    } catch (error) {
      if (!(error instanceof ShopError) || error.kind !== "unauthorized") throw error;
      await rejected(accessToken);
      return null;
    }
    const account = AccountSchema.safeParse(answer);
    if (!account.success) throw new ShopError("unavailable", "Shop gave no readable account");
    const { addresses, preferred_address_id: preferred, links } = account.data;
    const address = addresses?.find(({ id }) => id === preferred) ?? addresses?.[0];
    unansweredAt = Number.NEGATIVE_INFINITY;
    profile = { delivery: address === undefined ? null : { destination: address, text: describeAddress(address) }, manageUrl: manageLink(links), at: clock() };
    return profile;
  }

  async function status(): Promise<StoreAccountStatus> {
    if (pending !== null) return { state: "connecting", signIn: pending.signIn, connectedAt: null, expiresAt: null, deliverTo: null, manageUrl: null, problem: null };
    let trouble = problem;
    let known = profile;
    if (known === null || clock() - known.at > PROFILE_FRESH_MS) {
      const patience = AbortSignal.timeout(STATUS_PATIENCE_MS);
      try {
        if (clock() - unansweredAt >= STATUS_RETRY_MS) known = await readProfile(AbortSignal.any([closing.signal, patience]));
      } catch (error) {
        if (!(error instanceof ShopError) && !patience.aborted) throw error;
        unansweredAt = clock();
      }
      if (clock() - unansweredAt < STATUS_RETRY_MS) trouble = "Shop could not be asked about the account just now.";
    }
    const sign = await current();
    if (sign?.state !== "connected") {
      return { state: sign === null ? "disconnected" : "expired", signIn: null, connectedAt: sign?.connectedAt ?? null, expiresAt: null, deliverTo: null, manageUrl: null, problem: trouble };
    }
    return {
      state: "connected",
      signIn: null,
      connectedAt: sign.connectedAt,
      expiresAt: sign.expiresAt,
      deliverTo: known?.delivery?.text ?? null,
      manageUrl: known?.manageUrl ?? null,
      problem: trouble,
    };
  }

  async function stopPending(): Promise<void> {
    connecting?.stop.abort();
    await connecting?.done;
    const { stop, done } = pending ?? {};
    pending = null;
    stop?.abort();
    await done;
  }

  async function startSignIn(stopped: AbortSignal): Promise<void> {
    problem = null;
    const started = await post("/oauth/device", { resource: RESOURCE, scope: "openid personal_agent", device_name: "BrowserNet" }, stopped).catch(() => null);
    // The owner disconnected, or BrowserNet stops, before there was anything to approve.
    if (started === null || stopped.aborted) return;
    const { status: code, body } = started;
    const device = DeviceSchema.safeParse(body);
    const url = webUrl(device.data?.verification_uri_complete ?? device.data?.verification_uri);
    if (code !== 200 || !device.success || url === null) {
      problem = "Shop could not start the sign-in. Try again in a moment.";
      return;
    }
    const { device_code: deviceCode, user_code: userCode, expires_in: seconds, interval = 5 } = device.data;
    const deadline = clock() + seconds * 1_000;
    const stop = new AbortController();
    const attempt = {
      signIn: { url, code: userCode ?? null, expiresAt: new Date(deadline).toISOString() },
      stop,
      done: awaitApproval(deviceCode, interval * 1_000, deadline, AbortSignal.any([stop.signal, closing.signal]))
        .catch(() => {
          if (!stop.signal.aborted && !closing.signal.aborted) problem = "The sign-in could not be saved.";
        })
        .finally(() => {
          if (pending === attempt) pending = null;
        }),
    };
    pending = attempt;
  }

  return {
    token,
    rejected,
    status,

    async connect() {
      // Two clicks must not leave the owner with two codes, of which only one works.
      if (pending === null) {
        if (connecting === null) {
          const stop = new AbortController();
          connecting = { stop, done: startSignIn(AbortSignal.any([stop.signal, closing.signal])).finally(() => (connecting = null)) };
        }
        await connecting.done;
      }
      return status();
    },

    async disconnect() {
      await stopPending();
      problem = null;
      const accessToken = await token();
      // Forgotten here first, so that it is gone even when Shop cannot be reached.
      await keep(null);
      if (accessToken !== undefined) {
        const { status: code } = await post("/oauth/revoke", { token: accessToken, token_type_hint: "access_token" }, closing.signal);
        if (code !== 200) problem = "BrowserNet has forgotten the sign-in, but could not tell Shop. Remove the connection in your Shop account as well.";
      }
      return status();
    },

    async delivery(signal) {
      let known: Profile | null;
      try {
        known = await readProfile(signal);
      } catch (error) {
        if (!(error instanceof ShopError)) throw error;
        return { code: "ACCOUNT_NOT_READY", message: "Shop could not be asked for your delivery address just now. Try again in a moment." };
      }
      if (known === null) return { code: "ACCOUNT_NOT_READY", message: "BrowserNet does not know where to send this. Connect your Shop account in the BrowserNet console." };
      return known.delivery ?? { code: "ACCOUNT_NOT_READY", message: "Your Shop account has no delivery address. Add one in Shop." };
    },

    async close() {
      closing.abort();
      await stopPending();
    },
  };
}
