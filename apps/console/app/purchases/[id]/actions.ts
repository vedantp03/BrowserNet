"use server";

import { refresh } from "next/cache";
import { headers } from "next/headers";
import { approve, type DecisionResult, decline } from "@/lib/decide.ts";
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
