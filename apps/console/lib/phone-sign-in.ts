import { PhoneCodeSchema, PhoneSignInRequestSchema } from "@browsernet/contracts";
import type { ApiProblem, SignInApi } from "./api.ts";
import { type ActionResult, refused } from "./connections.ts";
import { checkSameOrigin, type HeaderReader } from "./request-guard.ts";
import { describeBrowser } from "./session.ts";

/** Null when this BrowserNet has no accounts to sign in to. */
export type SignInSource = () => Promise<SignInApi | null>;

const NOT_FROM_HERE = "This request did not come from the BrowserNet console, so it was refused.";
const NO_ACCOUNTS = "This BrowserNet has no accounts. Reload the page.";
const NO_ANSWER = "BrowserNet is not answering. Try again in a minute.";
const NUMBER_NEEDED = "Write your phone number.";
const CODE_NEEDED = "Write the code from the text.";
export const SIGN_IN_OVER = "This sign-in has ended. Start again with your phone number.";

const isOver = (problem: ApiProblem): boolean => problem.kind === "service" && problem.code === "NOT_FOUND";
const explain = (problem: ApiProblem): string => (isOver(problem) ? SIGN_IN_OVER : NO_ANSWER);

async function open(headers: HeaderReader, source: SignInSource): Promise<{ api: SignInApi } | { why: string }> {
  if (!checkSameOrigin(headers).ok) return { why: NOT_FROM_HERE };
  const api = await source();
  return api === null ? { why: NO_ACCOUNTS } : { api };
}

/** Gives the ID of the sign-in, which this browser has to keep. */
export async function startSignIn(headers: HeaderReader, form: FormData, source: SignInSource): Promise<ActionResult<string>> {
  const invitation = form.get("invitation");
  const request = PhoneSignInRequestSchema.safeParse({ phone: form.get("phone"), ...(typeof invitation === "string" && invitation.trim() !== "" && { invitation }) });
  if (!request.success) return refused(request.error.issues.some(({ path }) => path[0] === "phone") ? NUMBER_NEEDED : "This is no invitation. Copy it once more from the message that you got.");
  const opened = await open(headers, source);
  if ("why" in opened) return refused(opened.why);
  const answer = await opened.api.start(request.data);
  if (!answer.ok) return refused(explain(answer.problem));
  return "problem" in answer.data ? refused(answer.data.problem) : { kind: "done", value: answer.data.signIn.id };
}

export async function sendNewCode(headers: HeaderReader, id: string | null, source: SignInSource): Promise<ActionResult> {
  const opened = await open(headers, source);
  if ("why" in opened) return refused(opened.why);
  if (id === null) return refused(SIGN_IN_OVER);
  const answer = await opened.api.sendNewCode(id);
  if (!answer.ok) return refused(explain(answer.problem));
  return "problem" in answer.data ? refused(answer.data.problem) : { kind: "done", value: null };
}

/** Gives the session, which this browser has to keep. */
export async function enterCode(headers: HeaderReader, id: string | null, form: FormData, source: SignInSource): Promise<ActionResult<string>> {
  const entry = PhoneCodeSchema.safeParse({ code: form.get("code"), browser: describeBrowser(headers.get("user-agent")) });
  if (!entry.success) return refused(CODE_NEEDED);
  const opened = await open(headers, source);
  if ("why" in opened) return refused(opened.why);
  if (id === null) return refused(SIGN_IN_OVER);
  const answer = await opened.api.enterCode(id, entry.data);
  if (!answer.ok) return refused(explain(answer.problem));
  return "problem" in answer.data ? refused(answer.data.problem) : { kind: "done", value: answer.data.session };
}
