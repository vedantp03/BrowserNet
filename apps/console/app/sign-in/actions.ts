"use server";

import { refresh } from "next/cache";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ActionResult } from "@/lib/connections.ts";
import { enterCode, sendNewCode, startSignIn } from "@/lib/phone-sign-in.ts";
import { signInApi, signInId } from "@/lib/server.ts";
import { pageAfter, SESSION_COOKIE, SESSION_COOKIE_SETTINGS, SIGN_IN_COOKIE, SIGN_IN_COOKIE_SETTINGS, SIGN_IN_PATH, signInAddress } from "@/lib/session.ts";

export async function askForCode(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const result = await startSignIn(await headers(), form, signInApi);
  if (result.kind === "refused") return result;
  (await cookies()).set(SIGN_IN_COOKIE, result.value, SIGN_IN_COOKIE_SETTINGS);
  redirect(signInAddress(`${SIGN_IN_PATH}/code`, form.get("next"), form.get("invitation")));
}

export async function askForNewCode(): Promise<ActionResult> {
  const result = await sendNewCode(await headers(), await signInId(), signInApi);
  refresh();
  return result;
}

export async function signIn(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const result = await enterCode(await headers(), await signInId(), form, signInApi);
  if (result.kind === "refused") {
    refresh();
    return result;
  }
  const jar = await cookies();
  jar.set(SESSION_COOKIE, result.value, SESSION_COOKIE_SETTINGS);
  jar.delete({ name: SIGN_IN_COOKIE, path: SIGN_IN_PATH });
  redirect(pageAfter(form.get("next")));
}
