"use server";

import { refresh } from "next/cache";
import { headers } from "next/headers";
import { type ActionResult, chooseHelper, connectPhone, disconnectPhone, sendText, wakeByTask } from "@/lib/connections.ts";
import { connect } from "@/lib/server.ts";

export async function textBrowserNet(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const result = await sendText(await headers(), form, connect);
  refresh();
  return result;
}

export async function chooseWhoAnswers(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const result = await chooseHelper(await headers(), form, connect);
  refresh();
  return result;
}

export async function wakeAgentByTask(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const result = await wakeByTask(await headers(), form, connect);
  refresh();
  return result;
}

export async function connectThePhone(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const result = await connectPhone(await headers(), form, connect);
  refresh();
  return result;
}

export async function disconnectThePhone(): Promise<ActionResult> {
  const result = await disconnectPhone(await headers(), connect);
  refresh();
  return result;
}
