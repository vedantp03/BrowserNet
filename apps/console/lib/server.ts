import "server-only";
import { type AccountInfo, type AgentConnection, type AppInfo, type ConnectRequest, type PhoneSignIn, type Purchase, type StoreAccountStatus, TEXT_AGENT, type TextConversation, type TextHelpers } from "@browsernet/contracts";
import { isConsoleLogin } from "@browsernet/contracts/console-key";
import { cookies, headers } from "next/headers";
import { cache } from "react";
import { type Audit, createOwnerApi, createSignInApi, type OwnerApi, type SignInApi } from "./api.ts";
import { loadConfig } from "./config.ts";
import type { Problem } from "./copy.ts";
import { FINISHED_STATES, OPEN_STATES } from "./purchases.ts";
import { readSession, readSignInId, SESSION_COOKIE, SIGN_IN_COOKIE } from "./session.ts";

export type Loaded<T> = { ok: true; data: T } | { ok: false; problem: Problem };

export const FINISHED_LIMIT = 50;
const OPEN_LIMIT = 200;

/** The only way to the API. The proxy has checked the password already, but nothing may depend on the proxy alone. */
export const connect = cache(async (): Promise<{ ok: true; api: OwnerApi } | { ok: false; problem: Problem }> => {
  const loaded = await loadConfig(process.env, process.cwd());
  if (!loaded.ok) return loaded;
  const { config } = loaded;
  if (config.signIn === "phone") {
    const session = readSession((await cookies()).get(SESSION_COOKIE)?.value);
    // Whether it is still good is for the API to say.
    return session === null ? { ok: false, problem: { kind: "signed_out" } } : { ok: true, api: createOwnerApi({ apiUrl: config.apiUrl, ownerToken: session }, { isSession: true }) };
  }
  if (!isConsoleLogin((await headers()).get("authorization"), config.ownerToken.reveal())) return { ok: false, problem: { kind: "locked" } };
  return { ok: true, api: createOwnerApi(config) };
});

/** Null when nobody signs in with a phone here. */
export const signInApi = cache(async (): Promise<SignInApi | null> => {
  const loaded = await loadConfig(process.env, process.cwd());
  return loaded.ok && loaded.config.signIn === "phone" ? createSignInApi(loaded.config) : null;
});

/** The sign-in that this browser has begun. */
export const signInId = async (): Promise<string | null> => readSignInId((await cookies()).get(SIGN_IN_COOKIE)?.value);

/** Null when it has ended, or was never begun. */
export const loadSignIn = cache(async (): Promise<Loaded<PhoneSignIn | null>> => {
  const [api, id] = await Promise.all([signInApi(), signInId()]);
  if (api === null || id === null) return { ok: true, data: null };
  const found = await api.get(id);
  return !found.ok && found.problem.kind === "service" && found.problem.code === "NOT_FOUND" ? { ok: true, data: null } : found;
});

export const loadAccount = cache(async (): Promise<Loaded<AccountInfo>> => {
  const connection = await connect();
  return connection.ok ? connection.api.account() : connection;
});

/** Open purchases are asked for on their own, so a long history can never push one out of view. */
export const loadPurchases = cache(async (): Promise<Loaded<{ open: Purchase[]; finished: Purchase[] }>> => {
  const connection = await connect();
  if (!connection.ok) return connection;
  const [open, finished] = await Promise.all([
    connection.api.list(OPEN_STATES, OPEN_LIMIT),
    connection.api.list(FINISHED_STATES, FINISHED_LIMIT),
  ]);
  if (!open.ok) return open;
  if (!finished.ok) return finished;
  return { ok: true, data: { open: open.data, finished: finished.data } };
});

export const loadPurchase = cache(async (id: string): Promise<Loaded<{ purchase: Purchase; audit: Audit | null }>> => {
  const connection = await connect();
  if (!connection.ok) return connection;
  const [purchase, audit] = await Promise.all([connection.api.get(id), connection.api.audit(id)]);
  if (!purchase.ok) return purchase;
  return { ok: true, data: { purchase: purchase.data, audit: audit.ok ? audit.data : null } };
});

export const loadInfo = cache(async (): Promise<Loaded<AppInfo>> => {
  const connection = await connect();
  return connection.ok ? connection.api.info() : connection;
});

export const loadAgents = cache(async (): Promise<Loaded<AgentConnection[]>> => {
  const connection = await connect();
  return connection.ok ? connection.api.agents() : connection;
});

/** Null when the stores need no account of the owner's. */
export const loadStoreAccount = cache(async (): Promise<Loaded<StoreAccountStatus | null>> => {
  const [connection, info] = await Promise.all([connect(), loadInfo()]);
  if (!connection.ok) return connection;
  if (!info.ok) return info;
  return info.data.hasStoreAccount ? connection.api.storeAccount() : { ok: true, data: null };
});

export const loadTexts = cache(async (): Promise<Loaded<TextConversation>> => {
  const connection = await connect();
  return connection.ok ? connection.api.texts() : connection;
});

export const loadTextHelpers = cache(async (): Promise<Loaded<TextHelpers>> => {
  const connection = await connect();
  return connection.ok ? connection.api.textHelpers() : connection;
});

export const loadConnectRequest = cache(async (id: string): Promise<Loaded<ConnectRequest>> => {
  const connection = await connect();
  return connection.ok ? connection.api.connectRequest(id) : connection;
});

/** The name that the owner gave an agent. Its ID stands in for one that is not on the list. */
export async function agentName(id: string): Promise<string> {
  if (id === TEXT_AGENT.id) return "You, by text";
  const agents = await loadAgents();
  return (agents.ok ? agents.data.find((agent) => agent.id === id)?.name : undefined) ?? id;
}
