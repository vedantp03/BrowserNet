import { createHash, randomBytes } from "node:crypto";
import { BROWSERNET_USER_AGENT, type Secret, type StoreAccount, type StoreAccountStatus } from "@browsernet/contracts";
import { z } from "zod";
import { AddressSchema, describeAddress, type Destination } from "./checkout.ts";
import { ShopError, wait, type ShopClient } from "./client.ts";
import type { DeliveryAccount } from "./route.ts";
import { webUrl } from "./text.ts";

/**
 * Shop's public client for "a shopper's own agent or a prototype", as its documentation puts it. Its sign-ins
 * end after an hour. With a registration of its own, BrowserNet can renew them.
 */
const PUBLIC_CLIENT_ID = "5c733ab2-1903-400a-891e-7ba20c09e2a3";
const AUTH_URL = "https://accounts.shop.app";
const RESOURCE = "https://mcp.shop.com";
const TIMEOUT_MS = 20_000;
/** How long an answer about the account may be shown again. Quotes always ask anew. */
const PROFILE_FRESH_MS = 60_000;
/** A page that shows the status waits this long for Shop, and does not ask again right after a failure. */
const STATUS_PATIENCE_MS = 5_000;
const STATUS_RETRY_MS = 15_000;
const SCOPE = "openid personal_agent";
/** How long the owner may take on Shop's page before the address to it stops working. */
const SIGN_IN_LIMIT_MS = 10 * 60_000;
/** A token is renewed this long before its end, so that it does not run out during a call. */
const RENEW_EARLY_MS = 2 * 60_000;
/** A token that Shop refuses this soon after giving it out would only be refused again. */
const TOO_NEW_TO_RENEW_MS = 60_000;

const RenewalSchema = z.object({
  refreshToken: z.string().min(1),
  /** The registration that the token was given to. No other one can use it. */
  clientId: z.string().min(1),
  renewedAt: z.iso.datetime(),
});
const SavedSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("connected"), accessToken: z.string().min(1), connectedAt: z.iso.datetime(), expiresAt: z.iso.datetime().nullable(), renewal: RenewalSchema.optional() }),
  z.object({ state: z.literal("expired"), connectedAt: z.iso.datetime() }),
]);
type Saved = z.infer<typeof SavedSchema>;
type Connected = Extract<Saved, { state: "connected" }>;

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
const TokenSchema = z.object({ access_token: z.string().min(1).max(8_192), expires_in: z.number().positive().optional(), refresh_token: z.string().min(1).max(8_192).optional() });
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

/** BrowserNet's own registration with Shop, called an Agent Identity there. */
export interface ShopRegistration {
  clientId: string;
  clientSecret: Secret;
  /** Where Shop sends the owner's browser afterwards. It has to be on the registration's list. */
  redirectUri: string;
}

export interface ShopAccountOptions {
  client: ShopClient;
  secrets: SecretStore;
  /** Without one, the owner signs in through Shop's public client, once an hour. */
  registration?: ShopRegistration;
  fetch?: typeof fetch;
  authUrl?: string;
  clock?: () => number;
}

export interface ShopAccount extends StoreAccount, DeliveryAccount {
  close(): Promise<void>;
}

export function createShopAccount({ client, secrets, registration, fetch: send = fetch, authUrl = AUTH_URL, clock = Date.now }: ShopAccountOptions): ShopAccount {
  let saved: Promise<Saved | null> | null = null;
  let profile: Profile | null = null;
  let problem: string | null = null;
  let unansweredAt = Number.NEGATIVE_INFINITY;
  let pending: { signIn: NonNullable<StoreAccountStatus["signIn"]>; stop: AbortController; done: Promise<void>; exchange?: { state: string; verifier: string } } | null = null;
  let renewing: Promise<Connected> | null = null;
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
  async function post(path: string, form: Record<string, string>, signal: AbortSignal, clientId = PUBLIC_CLIENT_ID): Promise<{ status: number; body: unknown }> {
    try {
      const response = await send(new URL(path, authUrl), {
        method: "POST",
        redirect: "error",
        headers: { accept: "application/json", "user-agent": BROWSERNET_USER_AGENT },
        body: new URLSearchParams({ client_id: clientId, ...(clientId === registration?.clientId && { client_secret: registration.clientSecret.reveal() }), ...form }),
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

  function connected({ access_token: accessToken, expires_in: seconds, refresh_token: refreshToken }: z.infer<typeof TokenSchema>, earlier?: Connected): Connected {
    const now = clock();
    const at = new Date(now).toISOString();
    // A renewal may leave the refresh token out, which means that the old one stays good.
    const next = refreshToken ?? earlier?.renewal?.refreshToken;
    return {
      state: "connected",
      accessToken,
      connectedAt: earlier?.connectedAt ?? at,
      expiresAt: seconds === undefined ? null : new Date(now + seconds * 1_000).toISOString(),
      ...(next !== undefined && registration !== undefined && { renewal: { refreshToken: next, clientId: registration.clientId, renewedAt: at } }),
    };
  }

  /** Asks for the token until the owner has decided on Shop's page, or the code has expired. */
  async function awaitApproval(deviceCode: string, intervalMs: number, deadline: number, signal: AbortSignal): Promise<void> {
    let interval = intervalMs;
    while (clock() < deadline) {
      await wait(interval, signal);
      const { status, body } = await post("/oauth/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode }, signal);
      const token = TokenSchema.safeParse(body);
      if (status === 200 && token.success) {
        problem = null;
        // The public client gets no refresh token, and one of its could not be renewed with the registration.
        await keep(connected({ ...token.data, refresh_token: undefined }));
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

  const isOver = ({ expiresAt }: Connected): boolean => expiresAt !== null && Date.parse(expiresAt) <= clock();
  const canRenew = ({ renewal }: Connected): boolean => renewal !== undefined && renewal.clientId === registration?.clientId;

  /** Undefined when nobody is signed in. Throws ShopError when the sign-in has to be renewed and Shop cannot be asked. */
  async function token(): Promise<string | undefined> {
    const sign = await current();
    if (sign?.state !== "connected") return undefined;
    if (canRenew(sign) && sign.expiresAt !== null && Date.parse(sign.expiresAt) - RENEW_EARLY_MS <= clock()) {
      // Shop may accept a refresh token only once, so calls that need it at the same moment share one renewal.
      renewing ??= renew(sign).finally(() => (renewing = null));
      try {
        await renewing;
      } catch (error) {
        if (!(error instanceof ShopError) || isOver(sign)) throw error;
      }
      const renewed = await current();
      return renewed?.state === "connected" ? renewed.accessToken : undefined;
    }
    if (isOver(sign)) {
      await expire(sign);
      return undefined;
    }
    return sign.accessToken;
  }

  async function renew(sign: Connected): Promise<Connected> {
    const { refreshToken = "", clientId } = sign.renewal ?? {};
    const { status, body } = await post("/oauth/token", { grant_type: "refresh_token", refresh_token: refreshToken }, closing.signal, clientId);
    const answer = TokenSchema.safeParse(body);
    const now = await current();
    // The owner disconnected or signed in anew while Shop was thinking about it.
    if (now !== sign) return sign;
    if (status === 200 && answer.success) {
      const next = connected(answer.data, sign);
      await keep(next);
      return next;
    }
    if (OAuthErrorSchema.safeParse(body).data?.error === "invalid_grant") await expire(sign);
    else throw new ShopError("unavailable", "Shop could not renew the sign-in");
    return sign;
  }

  const expire = ({ connectedAt }: Saved): Promise<void> => keep({ state: "expired", connectedAt });

  async function rejected(refused: string): Promise<void> {
    const sign = await current();
    // A newer sign-in may have replaced the refused one in the meantime.
    if (sign?.state !== "connected" || sign.accessToken !== refused) return;
    const isNew = sign.renewal !== undefined && clock() - Date.parse(sign.renewal.renewedAt) < TOO_NEW_TO_RENEW_MS;
    // From here on it counts as over, so the next call renews it.
    if (canRenew(sign) && !isNew) await keep({ ...sign, expiresAt: new Date(clock()).toISOString() });
    else await expire(sign);
  }

  /** Null when nobody is signed in. Throws ShopError when Shop cannot say. */
  async function readProfile(signal: AbortSignal, isRetry = false): Promise<Profile | null> {
    const accessToken = await token();
    if (accessToken === undefined) return null;
    let answer: unknown;
    try {
      answer = await client.call("get_account", {}, { signal, token: accessToken });
    } catch (error) {
      if (!(error instanceof ShopError) || error.kind !== "unauthorized") throw error;
      await rejected(accessToken);
      return isRetry ? null : readProfile(signal, true);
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
      // The owner need not know about an end that BrowserNet puts off by itself.
      expiresAt: canRenew(sign) ? null : sign.expiresAt,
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

  /** Sends the owner to Shop and has Shop send them back with a code, as OAuth 2.1 wants it. */
  function startRedirect({ clientId, redirectUri }: ShopRegistration): void {
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const url = new URL("/oauth/authorize", authUrl);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    url.search = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: SCOPE, resource: RESOURCE, state, code_challenge: challenge, code_challenge_method: "S256" }).toString();
    const stop = new AbortController();
    const attempt = {
      signIn: { url: url.href, code: null, expiresAt: new Date(clock() + SIGN_IN_LIMIT_MS).toISOString() },
      stop,
      exchange: { state, verifier },
      done: wait(SIGN_IN_LIMIT_MS, AbortSignal.any([stop.signal, closing.signal])).then(
        () => {
          if (pending !== attempt) return;
          pending = null;
          problem = "You did not finish the sign-in on Shop's page in time.";
        },
        () => undefined,
      ),
    };
    pending = attempt;
  }

  async function startSignIn(stopped: AbortSignal): Promise<void> {
    problem = null;
    if (registration !== undefined) return startRedirect(registration);
    const started = await post("/oauth/device", { resource: RESOURCE, scope: SCOPE, device_name: "BrowserNet" }, stopped).catch(() => null);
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

    async finish(answer) {
      const attempt = pending;
      // Only the page that this sign-in opened knows its state, so nobody else can end it or sign the owner in as somebody else.
      if (registration === undefined || attempt?.exchange === undefined || attempt.exchange.state !== answer.state) return status();
      const { verifier } = attempt.exchange;
      delete attempt.exchange;
      if ("error" in answer) {
        problem = answer.error === "access_denied" ? "The connection was declined on Shop's page." : "Shop did not complete the sign-in.";
      } else {
        const { clientId, redirectUri } = registration;
        const form = { grant_type: "authorization_code", code: answer.code, redirect_uri: redirectUri, code_verifier: verifier };
        const { status: code, body } = await post("/oauth/token", form, AbortSignal.any([closing.signal, attempt.stop.signal]), clientId);
        const token = TokenSchema.safeParse(body);
        if (pending !== attempt) return status();
        if (code === 200 && token.success) await keep(connected(token.data));
        else if (OAuthErrorSchema.safeParse(body).data?.error === "invalid_client") problem = "Shop does not accept BrowserNet's own client ID and secret. Check them where BrowserNet's settings are kept.";
        else problem = "Shop did not complete the sign-in. Try again in a moment.";
      }
      if (pending === attempt) pending = null;
      attempt.stop.abort();
      return status();
    },

    async disconnect() {
      await stopPending();
      problem = null;
      const sign = await current();
      // Forgotten here first, so that it is gone even when Shop cannot be reached.
      await keep(null);
      if (sign?.state === "connected" && (sign.renewal !== undefined || !isOver(sign))) {
        const { accessToken, renewal } = sign;
        const form = renewal === undefined ? { token: accessToken, token_type_hint: "access_token" } : { token: renewal.refreshToken, token_type_hint: "refresh_token" };
        const { status: code } = await post("/oauth/revoke", form, closing.signal, renewal?.clientId);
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
