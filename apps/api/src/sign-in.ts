import { createHash, randomBytes } from "node:crypto";
import { AgentNameSchema, type ConnectApproval, type ConnectRequest, replaceUnseen, type SignInOrigin } from "@browsernet/contracts";
import { z } from "zod";
import type { AgentRegistry, Tokens } from "./agents.ts";
import { type AppClient, type AppClients, MAX_CLIENT_ID } from "./app-clients.ts";
import { wakeableApp } from "./wakers.ts";

/**
 * OAuth 2.1 for agent apps, as the Model Context Protocol asks for it: an app registers itself, sends the
 * owner's browser here, and gets tokens once the owner has said yes in the BrowserNet console.
 */

/** What every agent may do: ask for purchases and follow them. Approving is never part of it. */
export const SCOPE = "purchases";
/**
 * To read and answer the owner's texts as well. It is not among the scopes that apps can look up, because many
 * of them ask for all that they find, and only one agent can answer.
 */
export const TEXTS_SCOPE = "texts";
const REQUEST_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 2 * 60_000;
/** Of all owners together. The oldest that no owner has opened makes room for one more, because anybody can make them. */
const MAX_OPEN = 1_000;
/** The longest name that DNS allows. The owner has to see all of it, because the end says whose it is. */
const MAX_HOST_LENGTH = 253;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Apps on this computer that open themselves through an address of their own. */
const APP_SCHEMES = new Set(["cursor:", "vscode:", "vscode-insiders:", "windsurf:", "zed:", "claude:"]);

/** An error in the form that OAuth clients understand. */
export class SignInError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SignInError";
    this.code = code;
  }
}

const isLoopback = ({ protocol, hostname }: URL): boolean => protocol === "http:" && LOOPBACK.has(hostname);

/** Websites need https. A scheme with a dot belongs to whoever owns that name, which `javascript:` and the like do not have. */
function isAllowedReturn(raw: string): boolean {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  if (url.hash !== "" || url.username !== "" || url.password !== "" || url.hostname.length > MAX_HOST_LENGTH) return false;
  return url.protocol === "https:" || isLoopback(url) || APP_SCHEMES.has(url.protocol) || /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/.test(url.protocol);
}

/** Exact, except for the port of a program on this computer, which RFC 8252 leaves free. */
function matchesReturn(registered: string, presented: string): boolean {
  if (registered === presented) return true;
  const [a, b] = [new URL(registered), new URL(presented)];
  if (!isLoopback(a) || !isLoopback(b)) return false;
  a.port = "";
  b.port = "";
  return a.href === b.href;
}

function describeReturn(raw: string): SignInOrigin {
  const url = new URL(raw);
  if (url.protocol === "https:") return { returnsTo: url.host, local: false };
  return { returnsTo: isLoopback(url) ? url.host : url.protocol, local: true };
}

const RedirectUriSchema = z.string().max(2_000).refine(isAllowedReturn, "is not an address that BrowserNet can return to");
const RegistrationSchema = z.object({
  redirect_uris: z.array(RedirectUriSchema).min(1).max(10),
  client_name: z.string().optional().catch(undefined),
});

const AuthorizeSchema = z.object({
  client_id: z.string().max(MAX_CLIENT_ID),
  redirect_uri: z.string().max(2_000).refine(isAllowedReturn),
});
const AuthorizeDetailsSchema = z.object({
  response_type: z.literal("code"),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_challenge_method: z.literal("S256"),
});

const CodeFormSchema = z.object({ grant_type: z.literal("authorization_code"), code: z.string(), client_id: z.string(), redirect_uri: z.string().optional(), code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/) });
const RefreshFormSchema = z.object({ grant_type: z.literal("refresh_token"), refresh_token: z.string(), client_id: z.string() });

interface Asked {
  client: AppClient;
  redirectUri: string;
  challenge: string;
  state: string | undefined;
  wantsTexts: boolean;
  issuer: string;
  expiresAt: number;
  /** An owner has it on their screen. */
  isOpened: boolean;
}
interface Code extends Asked {
  approval: ConnectApproval;
  approvedAt: number;
  /** Those of the owner who said yes. */
  agents: AgentRegistry;
  /** Set once the code has been used, even while its tokens are still being saved. A second use takes them back. */
  issued: Promise<Tokens | null> | null;
}

export interface SignIn {
  metadata(origin: string): Record<string, unknown>;
  resourceMetadata(origin: string): Record<string, unknown>;
  /** Throws SignInError. */
  register(body: unknown): Record<string, unknown>;
  /** The address to send the owner's browser to. Throws SignInError when it must not go back to the app. */
  authorize(query: unknown, origin: string): string;
  /** Throws SignInError. */
  exchange(form: unknown, origin: string): Promise<Record<string, unknown>>;
  revoke(form: unknown): Promise<void>;

  /** As the owner of these agents sees it. Null when it does not exist, has expired or has been decided. */
  pending(id: string, agents: AgentRegistry): ConnectRequest | null;
  /** Lets the app shop for the owner of these agents. Where the owner's browser goes next, or null. */
  approve(id: string, approval: ConnectApproval, agents: AgentRegistry): string | null;
  decline(id: string): string | null;
}

const hashOf = (text: string): string => createHash("sha256").update(text, "utf8").digest("base64url");
const randomId = (): string => randomBytes(32).toString("base64url");

/** What an app calls itself, made safe to show. It can claim any name. */
function readAppName(claimed: string | undefined): string {
  const visible = replaceUnseen(claimed ?? "", " ").replace(/\s+/g, " ").trim().slice(0, 60);
  // Again, because the cut can go through the middle of an emoji.
  return AgentNameSchema.safeParse(replaceUnseen(visible, "")).data ?? "Unnamed app";
}

function withParams(address: string, params: Record<string, string | undefined>): string {
  const url = new URL(address);
  for (const [name, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(name, value);
  return url.href;
}

export interface SignInOptions {
  clients: AppClients;
  /** The agents of whoever this token was made for, whether or not it is still good. Null when it is nobody's. */
  agentsOf: (token: string) => Promise<AgentRegistry | null>;
  consoleUrl: string;
  clock?: () => number;
}

export function createSignIn({ clients, agentsOf, consoleUrl, clock = Date.now }: SignInOptions): SignIn {
  const requests = new Map<string, Asked>();
  const codes = new Map<string, Code>();

  function dropExpired(): void {
    const now = clock();
    for (const map of [requests, codes]) for (const [id, { expiresAt }] of map) if (expiresAt <= now) map.delete(id);
  }

  const answer = ({ accessToken, refreshToken, expiresInSeconds, forTexts }: Tokens): Record<string, unknown> => ({
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: expiresInSeconds,
    refresh_token: refreshToken,
    scope: forTexts ? `${SCOPE} ${TEXTS_SCOPE}` : SCOPE,
  });

  /** Tokens are for this BrowserNet only, under any of the names it has. */
  function checkResource(resource: unknown, origin: string): void {
    if (resource === undefined) return;
    const { hostname, port } = new URL(origin);
    const origins = LOOPBACK.has(hostname) ? ["localhost", "127.0.0.1"].map((host) => `http://${host}${port === "" ? "" : `:${port}`}`) : [origin];
    const known = origins.flatMap((own) => [own, `${own}/`, `${own}/mcp`]);
    if (typeof resource !== "string" || !known.includes(resource)) throw new SignInError("invalid_target", "This app wants to sign in to another address than the one of this BrowserNet. Remove BrowserNet from the app, and add it again with the address on the Connections page.");
  }

  function decide(id: string): Asked | null {
    dropExpired();
    const asked = requests.get(id) ?? null;
    requests.delete(id);
    return asked;
  }

  return {
    metadata: (origin) => ({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
    }),

    resourceMetadata: (origin) => ({
      resource: `${origin}/mcp`,
      resource_name: "BrowserNet",
      authorization_servers: [origin],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
    }),

    register(body) {
      const parsed = RegistrationSchema.safeParse(body);
      if (!parsed.success) {
        const aboutAddress = parsed.error.issues.some(({ path }) => path[0] === "redirect_uris");
        throw new SignInError(aboutAddress ? "invalid_redirect_uri" : "invalid_client_metadata", "BrowserNet needs 1 to 10 redirect_uris: https, http on this computer, or an app's own scheme");
      }
      const client = clients.register(readAppName(parsed.data.client_name), parsed.data.redirect_uris);
      if (client.id.length > MAX_CLIENT_ID) throw new SignInError("invalid_redirect_uri", "These redirect_uris are too long");
      return {
        client_id: client.id,
        client_id_issued_at: Math.floor(clock() / 1_000),
        client_name: client.appName,
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: SCOPE,
      };
    },

    authorize(query, origin) {
      const parsed = AuthorizeSchema.safeParse(query);
      const client = parsed.success ? clients.find(parsed.data.client_id) : null;
      if (!parsed.success || client === null) {
        throw new SignInError("invalid_client", "BrowserNet does not know this app any more. Remove BrowserNet from the app, add it again, and sign in once more.");
      }
      const { redirect_uri: redirectUri } = parsed.data;
      // Going back to an address that the app did not register would hand the permission to somebody else.
      if (!client.redirectUris.some((registered) => matchesReturn(registered, redirectUri))) {
        throw new SignInError("invalid_request", "This app asked to return to an address that it did not register. BrowserNet has stopped the sign-in.");
      }
      const { state, resource, scope } = z.object({ state: z.string().optional().catch(undefined), scope: z.string().optional().catch(undefined), resource: z.unknown().optional() }).parse(query);
      // Said here and not at the app's address. Anybody can register an app, so a link to BrowserNet could lead people to any page without asking them.
      const details = AuthorizeDetailsSchema.safeParse(query);
      if (!details.success) throw new SignInError("invalid_request", "This app asked for a kind of sign-in that BrowserNet does not have. BrowserNet has stopped the sign-in.");
      checkResource(resource, origin);

      dropExpired();
      if (requests.size >= MAX_OPEN) {
        const all = [...requests];
        const [oldest] = all.find(([, { isOpened }]) => !isOpened) ?? all[0] ?? [];
        if (oldest !== undefined) requests.delete(oldest);
      }
      const id = randomId();
      requests.set(id, { client, redirectUri, challenge: details.data.code_challenge, state, wantsTexts: scope?.split(" ").includes(TEXTS_SCOPE) === true, issuer: origin, expiresAt: clock() + REQUEST_TTL_MS, isOpened: false });
      return `${consoleUrl}/connect/${id}`;
    },

    async exchange(form, origin) {
      const refresh = RefreshFormSchema.safeParse(form);
      if (refresh.success) {
        checkResource(z.object({ resource: z.unknown().optional() }).parse(form).resource, origin);
        const { client_id: clientId, refresh_token: refreshToken } = refresh.data;
        const tokens = (await (await agentsOf(refreshToken))?.refresh(clientId, refreshToken)) ?? null;
        // An app that hears this registers again on its own.
        if (tokens === null && clients.find(clientId) === null) throw new SignInError("invalid_client", "BrowserNet does not know this app any more. Register again.");
        if (tokens === null) throw new SignInError("invalid_grant", "The refresh token is not valid. Sign in again.");
        return answer(tokens);
      }
      const parsed = CodeFormSchema.safeParse(form);
      if (!parsed.success) {
        const { data } = z.object({ grant_type: z.string() }).safeParse(form);
        const known = data?.grant_type === "authorization_code" || data?.grant_type === "refresh_token";
        throw new SignInError(data !== undefined && !known ? "unsupported_grant_type" : "invalid_request", "The token request is incomplete");
      }
      checkResource(z.object({ resource: z.unknown().optional() }).parse(form).resource, origin);

      dropExpired();
      const { code: secret, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier } = parsed.data;
      const code = codes.get(hashOf(secret));
      const invalid = new SignInError("invalid_grant", "The code is not valid. Sign in again.");
      if (code === undefined) throw invalid;
      const fits = code.client.id === clientId && (redirectUri === undefined || code.redirectUri === redirectUri) && hashOf(verifier) === code.challenge;
      if (code.issued !== null) {
        const earlier = fits ? await code.issued : null;
        if (earlier !== null) await code.agents.revoke(earlier.refreshToken);
        throw invalid;
      }
      // Used up by a wrong attempt as well, so that nobody can try again.
      code.issued = fits ? code.agents.signIn(code.client, code.approval, { origin: describeReturn(code.redirectUri), at: code.approvedAt, wantsTexts: code.wantsTexts, answersTexts: code.approval.answersTexts }) : Promise.resolve(null);
      const tokens = await code.issued;
      if (tokens === null) throw invalid;
      return answer(tokens);
    },

    async revoke(form) {
      const parsed = z.object({ token: z.string() }).safeParse(form);
      if (!parsed.success) throw new SignInError("invalid_request", "The token is missing");
      await (await agentsOf(parsed.data.token))?.revoke(parsed.data.token);
    },

    pending(id, agents) {
      dropExpired();
      const asked = requests.get(id);
      if (asked === undefined) return null;
      asked.isOpened = true;
      const { client, redirectUri, wantsTexts, expiresAt } = asked;
      const origin = describeReturn(redirectUri);
      return { id, appName: client.appName, ...origin, app: wakeableApp(origin), expiresAt: new Date(expiresAt).toISOString(), wantsTexts, earlier: agents.earlier(client.appName).slice(0, 5) };
    },

    approve(id, approval, agents) {
      const appName = requests.get(id)?.client.appName;
      if ("agentId" in approval && (appName === undefined || !agents.earlier(appName).some((agent) => agent.id === approval.agentId))) return null;
      const asked = decide(id);
      if (asked === null) return null;
      const secret = randomId();
      codes.set(hashOf(secret), { ...asked, agents, approval, approvedAt: clock(), issued: null, expiresAt: clock() + CODE_TTL_MS });
      return withParams(asked.redirectUri, { code: secret, state: asked.state, iss: asked.issuer });
    },

    decline(id) {
      const asked = decide(id);
      return asked && withParams(asked.redirectUri, { error: "access_denied", state: asked.state, iss: asked.issuer });
    },
  };
}
