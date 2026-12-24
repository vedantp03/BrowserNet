"use server";

import { refresh } from "next/cache";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { deleteAccount, signOut, signOutElsewhere } from "@/lib/account.ts";
import type { ActionResult } from "@/lib/connections.ts";
import { connect } from "@/lib/server.ts";
import { SESSION_COOKIE, SIGN_IN_PATH } from "@/lib/session.ts";

export async function signOutHere(): Promise<ActionResult> {
  const result = await signOut(await headers(), connect);
  if (result.kind === "refused") return result;
  (await cookies()).delete(SESSION_COOKIE);
  redirect(SIGN_IN_PATH);
}

export async function signOutTheOthers(): Promise<ActionResult> {
  const result = await signOutElsewhere(await headers(), connect);
  refresh();
  return result;
}

export async function deleteEverything(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const result = await deleteAccount(await headers(), form, connect);
  if (result.kind === "refused") {
    refresh();
    return result;
  }
  (await cookies()).delete(SESSION_COOKIE);
  redirect(`${SIGN_IN_PATH}?deleted`);
}
