"use server";

import { refresh } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { type ActionResult, connectStore, createKey, disconnectAgent, disconnectStore } from "@/lib/connections.ts";
import { connect } from "@/lib/server.ts";

export async function connectShop(): Promise<ActionResult> {
  const asked = await headers();
  const result = await connectStore(asked, connect);
  // A form that a browser sends by itself, before the scripts are there, may not lead to another site. The page then shows the link.
  const isByScript = asked.get("accept")?.includes("text/html") !== true;
  if (result.kind === "done" && result.value !== null && isByScript) redirect(result.value);
  refresh();
  return result.kind === "done" ? { kind: "done", value: null } : result;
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
