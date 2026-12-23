"use server";

import { refresh } from "next/cache";
import { headers } from "next/headers";
import type { ActionResult } from "@/lib/connections.ts";
import { approve, callOff, checkNow, claimOrder, type DecisionResult, decline, retry } from "@/lib/decide.ts";
import { connect } from "@/lib/server.ts";

export async function approvePurchase(_previous: DecisionResult | null, form: FormData): Promise<DecisionResult> {
  const result = await approve(await headers(), form, connect);
  refresh();
  return result;
}

export async function declinePurchase(_previous: DecisionResult | null, form: FormData): Promise<DecisionResult> {
  const result = await decline(await headers(), form, connect);
  refresh();
  return result;
}

export async function callOffPurchase(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const result = await callOff(await headers(), form, connect);
  refresh();
  return result;
}

export async function claimPurchaseOrder(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const result = await claimOrder(await headers(), form, connect);
  refresh();
  return result;
}

export async function retryPurchase(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const result = await retry(await headers(), form, connect);
  refresh();
  return result;
}

export async function checkPurchase(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  const result = await checkNow(await headers(), form, connect);
  refresh();
  return result;
}
