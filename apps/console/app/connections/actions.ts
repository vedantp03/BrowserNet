"use server";

import { refresh } from "next/cache";
import { headers } from "next/headers";
import { type ActionResult, connectStore, createKey, disconnectAgent, disconnectStore } from "@/lib/connections.ts";
import { connect } from "@/lib/server.ts";

export async function connectShop(): Promise<ActionResult> {
  const result = await connectStore(await headers(), connect);
  refresh();
  return result;
}

export async function disconnectShop(): Promise<ActionResult> {
  const result = await disconnectStore(await headers(), connect);
  refresh();
  return result;
}

export async function removeAgent(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const result = await disconnectAgent(await headers(), form, connect);
  refresh();
  return result;
}

export async function makeKey(_previous: ActionResult<string> | null, form: FormData): Promise<ActionResult<string>> {
  const result = await createKey(await headers(), form, connect);
  refresh();
  return result;
}
