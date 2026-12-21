import { z } from "zod";
import { type ApiProblem, type ApiResult, type OwnerApi, PurchaseIdSchema } from "./api.ts";
import { DECISION_ERROR_COPY, type Problem } from "./copy.ts";
import { checkSameOrigin, type HeaderReader } from "./request-guard.ts";

export type DecisionResult =
  | { kind: "done" }
  /** The API holds a different quote from the one this decision was about. Carries the refused hash. */
  | { kind: "quote_changed"; quoteHash: string }
  | { kind: "refused"; message: string };

export type ApiSource = () => Promise<{ ok: true; api: Pick<OwnerApi, "approve" | "decline"> } | { ok: false; problem: Problem }>;

const ApproveForm = z.object({ purchaseId: PurchaseIdSchema, quoteHash: z.string().regex(/^[0-9a-f]{64}$/) });
const DeclineForm = z.object({ purchaseId: PurchaseIdSchema });

const NOT_FROM_HERE = "This request did not come from the BrowserNet console, so it was refused. Nothing was approved.";
const UNREADABLE = "This decision was incomplete, so it was not sent. Reload the page and try again.";
const NOT_SENT = "The console is not connected to BrowserNet, so nothing was sent. Reload the page to see what is wrong.";

function explain(problem: ApiProblem, decision: "approval" | "decline"): string {
  switch (problem.kind) {
    case "service":
      return DECISION_ERROR_COPY[problem.code];
    case "unauthorized":
      return "BrowserNet did not accept the console's owner token. Nothing was approved.";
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
  if (!connection.ok) return { kind: "refused", message: NOT_SENT };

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
  if (!connection.ok) return { kind: "refused", message: NOT_SENT };

  const result: ApiResult<unknown> = await connection.api.decline(input.data.purchaseId);
  return result.ok ? { kind: "done" } : { kind: "refused", message: explain(result.problem, "decline") };
}
