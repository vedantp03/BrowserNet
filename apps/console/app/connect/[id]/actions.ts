"use server";

import { headers } from "next/headers";
import { type ActionResult, answerConnect } from "@/lib/connections.ts";
import { connect } from "@/lib/server.ts";

/** Does not refresh the page: the request is gone by then, and the page still has to lead back to the app. */
export async function answer(_previous: unknown, form: FormData): Promise<ActionResult<{ returnTo: string; connected: boolean }>> {
  return answerConnect(await headers(), form, connect);
}
