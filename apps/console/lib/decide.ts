import { z } from "zod";
import { type ApiProblem, type ApiResult, OrderIdSchema, type OwnerApi, PurchaseIdSchema } from "./api.ts";
import type { ActionResult } from "./connections.ts";
import { DECISION_ERROR_COPY, type Problem } from "./copy.ts";
import { checkSameOrigin, type HeaderReader } from "./request-guard.ts";

export type DecisionResult =
  | { kind: "done" }
  /** The API holds a different quote from the one this decision was about. Carries the refused hash. */
  | { kind: "quote_changed"; quoteHash: string }
  | { kind: "refused"; message: string };

type DecisionApi = Pick<OwnerApi, "approve" | "decline" | "cancel" | "check" | "retry" | "claim">;
export type ApiSource = () => Promise<{ ok: true; api: DecisionApi } | { ok: false; problem: Problem }>;

const ApproveForm = z.object({ purchaseId: PurchaseIdSchema, quoteHash: z.string().regex(/^[0-9a-f]{64}$/) });
const DeclineForm = z.object({ purchaseId: PurchaseIdSchema });

const NOT_FROM_HERE = "This request did not come from the BrowserNet console, so it was refused. Nothing was approved.";
const UNREADABLE = "This decision was incomplete, so it was not sent. Reload the page and try again.";
const INCOMPLETE = "This request was incomplete, so it was not sent. Reload the page and try again.";
const NOT_SENT = "The console is not connected to BrowserNet, so nothing was sent. Reload the page to see what is wrong.";

const SIGNED_OUT = "You are not signed in any more, so nothing was sent. Reload the page to sign in again.";
const whyNotSent = (problem: Problem): string => (problem.kind === "signed_out" ? SIGNED_OUT : NOT_SENT);

function explain(problem: ApiProblem, decision: "approval" | "decline"): string {
  switch (problem.kind) {
    case "service":
      return DECISION_ERROR_COPY[problem.code];
    case "unauthorized":
      return "BrowserNet did not accept the console's owner token. Nothing was approved.";
    case "signed_out":
      return SIGNED_OUT;
    case "unreachable":
    case "unexpected":
      return `BrowserNet did not give a clear answer, so your ${decision} may or may not have been recorded. Reload the page to see. Deciding again cannot pay twice.`;
  }
}

/**
 * Sends the hash of the quote that was on the owner's screen. It never looks up the current quote:
 * a fresh hash would approve a total that the owner has not seen.
 */
export async function approve(headers: HeaderReader, form: FormData, source: ApiSource): Promise<DecisionResult> {
  if (!checkSameOrigin(headers).ok) return { kind: "refused", message: NOT_FROM_HERE };
  const input = ApproveForm.safeParse({ purchaseId: form.get("purchaseId"), quoteHash: form.get("quoteHash") });
  if (!input.success) return { kind: "refused", message: UNREADABLE };
  const connection = await source();
  if (!connection.ok) return { kind: "refused", message: whyNotSent(connection.problem) };

  const { purchaseId, quoteHash } = input.data;
  const result: ApiResult<unknown> = await connection.api.approve(purchaseId, quoteHash);
  if (result.ok) return { kind: "done" };
  if (result.problem.kind === "service" && result.problem.code === "QUOTE_CHANGED") return { kind: "quote_changed", quoteHash };
  return { kind: "refused", message: explain(result.problem, "approval") };
}

export async function decline(headers: HeaderReader, form: FormData, source: ApiSource): Promise<DecisionResult> {
  if (!checkSameOrigin(headers).ok) return { kind: "refused", message: NOT_FROM_HERE };
  const input = DeclineForm.safeParse({ purchaseId: form.get("purchaseId") });
  if (!input.success) return { kind: "refused", message: UNREADABLE };
  const connection = await source();
  if (!connection.ok) return { kind: "refused", message: whyNotSent(connection.problem) };

  const result: ApiResult<unknown> = await connection.api.decline(input.data.purchaseId);
  return result.ok ? { kind: "done" } : { kind: "refused", message: explain(result.problem, "decline") };
}

/** For everything but the decision about a quote. */
async function sendAction(headers: HeaderReader, form: FormData, source: ApiSource, send: (api: DecisionApi, purchaseId: string) => Promise<ApiResult<unknown>>, tooLate: string): Promise<ActionResult> {
  const refused = (message: string): ActionResult => ({ kind: "refused", message });
  if (!checkSameOrigin(headers).ok) return refused("This request did not come from the BrowserNet console, so it was refused.");
  const input = DeclineForm.safeParse({ purchaseId: form.get("purchaseId") });
  if (!input.success) return refused(INCOMPLETE);
  const connection = await source();
  if (!connection.ok) return refused(whyNotSent(connection.problem));
  const result = await send(connection.api, input.data.purchaseId);
  if (result.ok) return { kind: "done", value: null };
  if (result.problem.kind === "service" && result.problem.code === "WRONG_STATE") return refused(tooLate);
  if (result.problem.kind === "signed_out") return refused(SIGNED_OUT);
  return refused("BrowserNet did not give a clear answer. Reload the page to see where this purchase stands.");
}

const MOVED_ON = "This purchase has already moved on. Reload the page to see where it stands.";

export const callOff = (headers: HeaderReader, form: FormData, source: ApiSource) =>
  sendAction(headers, form, source, (api, id) => api.cancel(id), "This was not called off, because the store has an order for it or it has ended. Reload the page to see which. Only the store can cancel an order.");

export const checkNow = (headers: HeaderReader, form: FormData, source: ApiSource) => sendAction(headers, form, source, (api, id) => api.check(id), MOVED_ON);

/** The owner has seen to what a purchase waits for. */
export const retry = (headers: HeaderReader, form: FormData, source: ApiSource) => sendAction(headers, form, source, (api, id) => api.retry(id), MOVED_ON);

/** The owner says which order belongs to a purchase. */
export async function claimOrder(headers: HeaderReader, form: FormData, source: ApiSource): Promise<ActionResult> {
  const orderId = OrderIdSchema.safeParse(form.get("orderId"));
  if (!orderId.success) return { kind: "refused", message: INCOMPLETE };
  return sendAction(headers, form, source, (api, id) => api.claim(id, orderId.data), "This order can no longer be chosen for this purchase. Reload the page to see the current ones.");
}
