"use server";

import { refresh } from "next/cache";
import { headers } from "next/headers";
import { type ActionResult, sendText } from "@/lib/connections.ts";
import { connect } from "@/lib/server.ts";

export async function textBrowserNet(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const result = await sendText(await headers(), form, connect);
  refresh();
  return result;
}
