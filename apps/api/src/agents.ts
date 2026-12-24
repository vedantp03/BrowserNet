import { createHash, randomBytes, randomUUID } from "node:crypto";
import { type AgentConnection, AgentConnectionSchema, AgentNameSchema, type SignInOrigin } from "@browsernet/contracts";
import { z } from "zod";
import type { AppClient } from "./app-clients.ts";
import type { SecretFile } from "./secret-file.ts";

export const ACCESS_TTL_MS = 60 * 60_000;
/** Counted from the last use, because every refresh hands out a new one. */
const REFRESH_TTL_MS = 90 * 24 * 60 * 60_000;
/**
 * A used refresh token still works for this long, until one that came from it has been used. Its answer may
 * have been lost, and one app can run in several windows that share a sign-in and refresh at the same moment.
 */
const REUSE_GRACE_MS = 60_000;
const LAST_USED_STEP_MS = 60_000;
const MAX_SIGN_INS_PER_AGENT = 20;
/** Tokens of one sign-in that are good at the same time. Windows that refresh at once leave some behind. */
const MAX_TOKENS_PER_SIGN_IN = 20;
const MAX_ORIGINS_SHOWN = 10;

const TimeSchema = z.iso.datetime();
const HashSchema = z.string().regex(/^[0-9a-f]{64}$/);

const SignInSchema = z.object({
  /** Also part of every refresh token, so that one that was used up long ago is still recognized. */
  id: z.string().min(16),
  clientId: z.string(),
  access: z.array(z.object({ hash: HashSchema, expiresAt: TimeSchema })),
  refresh: z.array(z.object({ hash: HashSchema, expiresAt: TimeSchema, /** The token it was exchanged for. */ parent: HashSchema.nullable() })),
  /** Refresh tokens that were used just now. */
  used: z.array(z.object({ hash: HashSchema, at: TimeSchema })),
});
type SignInRecord = z.infer<typeof SignInSchema>;

const AgentSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  via: z.enum(["key", "sign_in"]),
  /** What the app calls itself. Null for an agent that uses a key. */
  appName: z.string().nullable(),
  connectedAt: TimeSchema,
  lastUsedAt: TimeSchema.nullable(),
  disconnectedAt: TimeSchema.nullable(),
  keyHash: HashSchema.nullable(),
  signIns: z.array(SignInSchema),
  /** Kept after the sign-ins themselves have ended. Newest first. */
  origins: AgentConnectionSchema.shape.signIns,
});
type Agent = z.infer<typeof AgentSchema>;

/** Apps that registered before an ID said everything about its app. */
const EarlierClientSchema = z.object({ id: z.string().min(1), appName: z.string(), redirectUris: z.array(z.string()).min(1) });

const StateSchema = z.object({ agents: z.array(AgentSchema), clients: z.array(EarlierClientSchema).default([]) });

export interface Tokens {
  agentId: string;
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

/** Who may shop for the owner. Keys and tokens are only kept as hashes. */
export interface AgentRegistry {
  /** The agent that this key or access token belongs to, or null. */
  identify(credential: string): string | null;
  /** Newest first, with the disconnected ones. */
  list(): AgentConnection[];
  /** Whether it was here and may not do anything any more. */
  isDisconnected(id: string): boolean;
  createKey(name: string): Promise<{ agent: AgentConnection; key: string }>;
  /** Makes a key from elsewhere work, unless the owner has disconnected that agent. */
  adoptKey(id: string, name: string, key: string): Promise<void>;
  /** Null when there is no such agent. */
  disconnect(id: string): Promise<AgentConnection | null>;

  /** An app from the time when this kept a list of them. */
  earlierClient(id: string): AppClient | null;
  /** Earlier agents of an app with this name, newest first. */
  earlier(appName: string): AgentConnection[];
  /**
   * Tokens for a new agent, or for an earlier one that signs in again. Null when that one is gone, or was
   * disconnected after the owner had said yes.
   */
  signIn(client: AppClient, agent: { name: string } | { agentId: string }, approved: { origin: SignInOrigin; at: number }): Promise<Tokens | null>;
  /** Null when the refresh token is not valid for this app. */
  refresh(clientId: string, refreshToken: string): Promise<Tokens | null>;
  /** Ends the sign-in that this token belongs to. */
  revoke(token: string): Promise<void>;
  close(): Promise<void>;
}

const hashOf = (secret: string): string => createHash("sha256").update(secret, "utf8").digest("hex");

export interface AgentRegistryOptions {
  file: SecretFile;
  /** Part of every key and token, for finding this registry among those of other people. Letters and digits. */
  personId?: string;
  /** Called when an agent has signed in, for the first time or again. */
  onSignIn?: (agent: AgentConnection) => void;
  /** Called when an agent has lost its last way in, whoever ended that. The change is saved before, and is only reported as done after. */
  onDisconnect?: (agent: AgentConnection) => Promise<void>;
  clock?: () => number;
}

/** Whose registry a key or token is from. It says nothing about whether that knows it. */
export const personIn = (credential: string): string | null => /^bn_(?:agent|access|refresh)_([a-z0-9]+)_/.exec(credential)?.[1] ?? null;

export async function openAgentRegistry({ file, personId, onSignIn = () => undefined, onDisconnect = async () => undefined, clock = Date.now }: AgentRegistryOptions): Promise<AgentRegistry> {
  const newSecret = (kind: "agent" | "access" | "refresh"): string => `bn_${kind}_${personId === undefined ? "" : `${personId}_`}${randomBytes(32).toString("base64url")}`;
  const saved = await file.load();
  const parsed = StateSchema.safeParse(saved ?? (saved === null ? { agents: [] } : undefined));
  // Starting over would silently disconnect every agent, so that is left to the owner.
  if (!parsed.success) throw new Error("The list of connected agents is damaged. Delete .data/agents.json to start over, and connect your agents again.");
  const state = parsed.data;

  /** Hash of a key or access token -> its agent. Secrets are random, so looking a hash up gives nothing away. */
  let index = new Map<string, { agent: Agent; until: number }>();
  const iso = (ms: number): string => new Date(ms).toISOString();
  const isOver = ({ expiresAt }: { expiresAt: string }): boolean => Date.parse(expiresAt) <= clock();

  /** Drops what has run out. An agent without any sign-in left cannot do anything, so it is shown as disconnected. */
  function tidy(): void {
    for (const agent of state.agents) {
      const lastUse = (signIn: SignInRecord): number => Math.max(...signIn.refresh.map(({ expiresAt }) => Date.parse(expiresAt)));
      const latest = Math.max(...agent.signIns.map(lastUse));
      for (const signIn of agent.signIns) {
        signIn.refresh = signIn.refresh.filter((token) => !isOver(token)).slice(-MAX_TOKENS_PER_SIGN_IN);
        signIn.access = signIn.access.filter((token) => !isOver(token)).slice(-MAX_TOKENS_PER_SIGN_IN);
        signIn.used = signIn.used.filter(({ at }) => clock() - Date.parse(at) <= REUSE_GRACE_MS).slice(-MAX_TOKENS_PER_SIGN_IN);
      }
      const open = agent.signIns.filter(({ refresh }) => refresh.length > 0);
      agent.signIns = open.toSorted((a, b) => lastUse(a) - lastUse(b)).slice(-MAX_SIGN_INS_PER_AGENT);
      if (agent.via === "sign_in" && agent.signIns.length === 0) agent.disconnectedAt ??= iso(Math.min(clock(), Number.isFinite(latest) ? latest : clock()));
    }
  }

  function reindex(): void {
    index = new Map();
    for (const agent of state.agents) {
      if (agent.disconnectedAt !== null) continue;
      if (agent.keyHash !== null) index.set(agent.keyHash, { agent, until: Number.POSITIVE_INFINITY });
      for (const { hash, expiresAt } of agent.signIns.flatMap(({ access }) => access)) index.set(hash, { agent, until: Date.parse(expiresAt) });
    }
  }
  tidy();
  reindex();

  /** Agents whose end has not been reported. */
  const watched = new Set<string>();
  function watch(): void {
    for (const { id, disconnectedAt } of state.agents) if (disconnectedAt === null) watched.add(id);
  }
  watch();

  async function commit(): Promise<void> {
    tidy();
    reindex();
    watch();
    await file.save(state);
    for (const agent of state.agents) {
      if (agent.disconnectedAt === null || !watched.delete(agent.id)) continue;
      try {
        await onDisconnect(shown(agent));
      } catch (error) {
        // The next change reports it again, such as a second click on "Disconnect".
        watched.add(agent.id);
        throw error;
      }
    }
  }

  const shown = ({ id, name, via, connectedAt, lastUsedAt, disconnectedAt, origins }: Agent): AgentConnection => ({ id, name, via, connectedAt, lastUsedAt, disconnectedAt, signIns: origins });
  const newestFirst = (agents: Agent[]): AgentConnection[] => {
    tidy();
    return agents.toSorted((a, b) => Date.parse(b.connectedAt) - Date.parse(a.connectedAt)).map(shown);
  };

  function addAgent(fields: Pick<Agent, "name" | "via"> & Partial<Agent>): Agent {
    const agent: Agent = { id: `agent_${randomUUID()}`, appName: null, connectedAt: iso(clock()), lastUsedAt: null, disconnectedAt: null, keyHash: null, signIns: [], origins: [], ...fields };
    state.agents.push(agent);
    return agent;
  }

  function issue(agent: Agent, signIn: SignInRecord, parent: string | null): Tokens {
    const now = clock();
    const accessToken = newSecret("access");
    const refreshToken = `${newSecret("refresh")}.${signIn.id}`;
    signIn.access.push({ hash: hashOf(accessToken), expiresAt: iso(now + ACCESS_TTL_MS) });
    signIn.refresh.push({ hash: hashOf(refreshToken), expiresAt: iso(now + REFRESH_TTL_MS), parent });
    return { agentId: agent.id, accessToken, refreshToken, expiresInSeconds: ACCESS_TTL_MS / 1_000 };
  }

  function findSignIn(matches: (signIn: SignInRecord) => boolean): { agent: Agent; signIn: SignInRecord } | null {
    for (const agent of state.agents) {
      const signIn = agent.signIns.find(matches);
      if (signIn !== undefined) return { agent, signIn };
    }
    return null;
  }

  function end(agent: Agent, signIn: SignInRecord): void {
    agent.signIns = agent.signIns.filter((other) => other !== signIn);
  }

  return {
    identify(credential) {
      const now = clock();
      const entry = index.get(hashOf(credential));
      if (entry === undefined || entry.until <= now) return null;
      const { agent } = entry;
      if (agent.lastUsedAt === null || now - Date.parse(agent.lastUsedAt) >= LAST_USED_STEP_MS) {
        agent.lastUsedAt = iso(now);
        // Only shown to the owner. The next save repeats it if this one fails.
        file.save(state).catch(() => undefined);
      }
      return agent.id;
    },

    list: () => newestFirst(state.agents),

    isDisconnected: (id) => state.agents.some((agent) => agent.id === id && agent.disconnectedAt !== null),

    async createKey(name) {
      const key = newSecret("agent");
      const agent = addAgent({ name: AgentNameSchema.parse(name), via: "key", keyHash: hashOf(key) });
      await commit();
      return { agent: shown(agent), key };
    },

    async adoptKey(id, name, key) {
      const known = state.agents.find((agent) => agent.id === id);
      if (known?.keyHash === hashOf(key) && known.name === name) return;
      if (known === undefined) addAgent({ id, name, via: "key", keyHash: hashOf(key) });
      else Object.assign(known, { name, keyHash: hashOf(key) });
      await commit();
    },

    async disconnect(id) {
      const agent = state.agents.find((candidate) => candidate.id === id);
      if (agent === undefined) return null;
      agent.disconnectedAt ??= iso(clock());
      agent.signIns = [];
      await commit();
      return shown(agent);
    },

    earlierClient: (id) => state.clients.find((client) => client.id === id) ?? null,

    earlier: (appName) => newestFirst(state.agents.filter((agent) => agent.via === "sign_in" && agent.appName === appName)),

    async signIn(client, wanted, { origin, at }) {
      let agent: Agent | undefined;
      if ("name" in wanted) agent = addAgent({ name: AgentNameSchema.parse(wanted.name), via: "sign_in", appName: client.appName });
      else {
        agent = state.agents.find(({ id, via, appName }) => id === wanted.agentId && via === "sign_in" && appName === client.appName);
        if (agent === undefined || (agent.disconnectedAt !== null && Date.parse(agent.disconnectedAt) >= at)) return null;
        agent.disconnectedAt = null;
      }
      const signIn: SignInRecord = { id: randomUUID(), clientId: client.id, access: [], refresh: [], used: [] };
      agent.signIns.push(signIn);
      agent.origins = [{ ...origin, at: iso(clock()) }, ...agent.origins].slice(0, MAX_ORIGINS_SHOWN);
      const tokens = issue(agent, signIn, null);
      await commit();
      onSignIn(shown(agent));
      return tokens;
    },

    async refresh(clientId, refreshToken) {
      tidy();
      const hash = hashOf(refreshToken);
      const found = findSignIn(({ id }) => refreshToken.endsWith(`.${id}`));
      if (found === null || found.signIn.clientId !== clientId) return null;
      const { agent, signIn } = found;
      const current = signIn.refresh.find((token) => token.hash === hash);
      if (current === undefined && !signIn.used.some((token) => token.hash === hash)) {
        // It was used up before, so somebody has a copy, and nobody can tell who of the two is the app.
        end(agent, signIn);
        await commit();
        return null;
      }
      if (current !== undefined) {
        signIn.refresh = signIn.refresh.filter((token) => token !== current);
        signIn.used = [...signIn.used.filter((token) => token.hash !== current.parent), { hash, at: iso(clock()) }];
      }
      const tokens = issue(agent, signIn, hash);
      await commit();
      return tokens;
    },

    async revoke(token) {
      const hash = hashOf(token);
      const found = findSignIn(({ access, refresh, used }) => [...access, ...refresh, ...used].some((known) => known.hash === hash));
      if (found === null) return;
      end(found.agent, found.signIn);
      await commit();
    },

    close: () => file.save(state),
  };
}
