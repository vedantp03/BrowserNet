import "server-only";
import type { Purchase } from "@browsernet/contracts";
import { cache } from "react";
import { type Audit, createOwnerApi, type OwnerApi } from "./api.ts";
import { loadConfig } from "./config.ts";
import type { Problem } from "./copy.ts";
import { FINISHED_STATES, OPEN_STATES } from "./purchases.ts";

export type Loaded<T> = { ok: true; data: T } | { ok: false; problem: Problem };

export const FINISHED_LIMIT = 50;
const OPEN_LIMIT = 200;

export const connect = cache(async (): Promise<{ ok: true; api: OwnerApi } | { ok: false; problem: Problem }> => {
  const loaded = await loadConfig(process.env, process.cwd());
  return loaded.ok ? { ok: true, api: createOwnerApi(loaded.config) } : loaded;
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
