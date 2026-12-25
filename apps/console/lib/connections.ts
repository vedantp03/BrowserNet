import { AgentNameSchema, ClaudeTaskSchema, type ConnectApproval, IncomingTextSchema, PhoneSetupSchema, TextHelperIdSchema } from "@browsernet/contracts";
import { z } from "zod";
import { desktopConfig } from "./agent-apps.ts";
import { AgentIdSchema, type ApiProblem, type ApiResult, ConnectIdSchema, type OwnerApi } from "./api.ts";
import type { Problem } from "./copy.ts";
import { checkSameOrigin, type HeaderReader } from "./request-guard.ts";
import { UNCLEAR } from "./unclear.ts";

export type ActionResult<T = null> = { kind: "done"; value: T } | { kind: "refused"; message: string };
export type ApiSource = () => Promise<{ ok: true; api: OwnerApi } | { ok: false; problem: Problem }>;

const NOT_FROM_HERE = "This request did not come from the BrowserNet console, so it was refused.";
const NOT_SENT = "The console is not connected to BrowserNet, so nothing was sent. Reload the page to see what is wrong.";
const NAME_NEEDED = "Give it a name of up to 60 characters, on one line.";

export const refused = (message: string): ActionResult<never> => ({ kind: "refused", message });

const SIGNED_OUT = "You are not signed in any more. Reload the page to sign in again.";

function explain(problem: ApiProblem, gone: string): string {
  if (problem.kind === "signed_out") return SIGNED_OUT;
  if (problem.kind === "service" && problem.code === "NOT_FOUND") return gone;
  if (problem.kind === "unreachable" || problem.kind === "unexpected") return UNCLEAR.other;
  return "BrowserNet turned this down. Reload the page and try again.";
}

export async function run<T, V>(headers: HeaderReader, source: ApiSource, work: (api: OwnerApi) => Promise<ApiResult<T>>, value: (data: T) => V, gone = "This is no longer there. Reload the page."): Promise<ActionResult<V>> {
  if (!checkSameOrigin(headers).ok) return refused(NOT_FROM_HERE);
  const connection = await source();
  if (!connection.ok) return refused(connection.problem.kind === "signed_out" ? SIGNED_OUT : NOT_SENT);
  const result = await work(connection.api);
  return result.ok ? { kind: "done", value: value(result.data) } : refused(explain(result.problem, gone));
}

export const connectStore = (headers: HeaderReader, source: ApiSource) => run(headers, source, (api) => api.connectStore(), () => null);
export const disconnectStore = (headers: HeaderReader, source: ApiSource) => run(headers, source, (api) => api.disconnectStore(), () => null);

export async function sendText(headers: HeaderReader, form: FormData, source: ApiSource): Promise<ActionResult> {
  const incoming = IncomingTextSchema.safeParse({ text: form.get("text"), seen: form.get("seen") || null });
  if (!incoming.success) return refused("Write something of up to 500 characters.");
  return run(headers, source, (api) => api.sendText(incoming.data), () => null);
}

/** Its answer says in words for the owner why something was not done. */
async function runAnswered(headers: HeaderReader, source: ApiSource, work: (api: OwnerApi) => Promise<ApiResult<{ problem: string | null }>>): Promise<ActionResult> {
  const result = await run(headers, source, work, ({ problem }) => problem);
  if (result.kind === "refused") return result;
  return result.value === null ? { kind: "done", value: null } : refused(result.value);
}

export async function connectPhone(headers: HeaderReader, form: FormData, source: ApiSource): Promise<ActionResult> {
  const setup = PhoneSetupSchema.safeParse({ owner: form.get("owner") });
  if (!setup.success) return refused("Write your phone number.");
  return runAnswered(headers, source, (api) => api.connectPhone(setup.data));
}

export const disconnectPhone = (headers: HeaderReader, source: ApiSource) => runAnswered(headers, source, (api) => api.disconnectPhone());

/** Without an ID, BrowserNet answers by its own rules again. */
export async function chooseHelper(headers: HeaderReader, form: FormData, source: ApiSource): Promise<ActionResult> {
  const wanted = TextHelperIdSchema.nullable().safeParse(form.get("helper"));
  if (!wanted.success) return refused("This request was incomplete, so it was not sent.");
  return runAnswered(headers, source, async (api) => {
    const chosen = await api.chooseTextHelper(wanted.data);
    if (!chosen.ok) return chosen;
    if (chosen.data.chosen === wanted.data) return { ok: true, data: { problem: null } };
    const option = chosen.data.available.find(({ id }) => id === wanted.data);
    return { ok: true, data: { problem: option?.problem ?? "This agent is not connected any more. Reload the page." } };
  });
}

/** People also paste the whole command that Claude shows as an example, so both are looked for in all of it. */
export async function wakeByTask(headers: HeaderReader, form: FormData, source: ApiSource): Promise<ActionResult> {
  const agentId = AgentIdSchema.safeParse(form.get("agentId"));
  if (!agentId.success) return refused("This request was incomplete, so it was not sent.");
  const [first, second] = [form.get("token"), form.get("address")].map((field) => (typeof field === "string" ? field.trim() : ""));
  const given = `${first}\n${second}`;
  const token = ClaudeTaskSchema.shape.token.safeParse(/sk-ant-[\w-]+/.exec(given)?.[0]);
  if (!token.success) return refused(`${first === "" ? "The token is missing." : "This is not a token from Claude."} It begins with sk-ant- and is shown once, when you make it.`);
  const address = ClaudeTaskSchema.shape.address.safeParse(/https:\/\/api\.anthropic\.com\/[\w/-]+\/fire(?![\w/-])/.exec(given)?.[0]);
  if (!address.success) return refused(`${second === "" ? "The Fire URL is missing." : "This is not a Fire URL from Claude."} It begins with https://api.anthropic.com and ends with /fire.`);
  return runAnswered(headers, source, (api) => api.wakeByTask({ agentId: agentId.data, address: address.data, token: token.data }));
}

export async function disconnectAgent(headers: HeaderReader, form: FormData, source: ApiSource): Promise<ActionResult> {
  const id = AgentIdSchema.safeParse(form.get("agentId"));
  if (!id.success) return refused("This request was incomplete, so it was not sent.");
  return run(headers, source, (api) => api.disconnectAgent(id.data), () => null);
}

/** Gives the text to paste into the app, with the key in it. It is in no other answer, so the page has to show it now. */
export async function createKey(headers: HeaderReader, form: FormData, source: ApiSource): Promise<ActionResult<string>> {
  const name = AgentNameSchema.safeParse(form.get("name"));
  if (!name.success) return refused(NAME_NEEDED);
  const make = async (api: OwnerApi): Promise<ApiResult<string>> => {
    // Asked first, so that no key is made that the page could not then explain.
    const info = await api.info();
    if (!info.ok) return info;
    const { stdio } = info.data;
    const isDesktop = form.get("kind") === "desktop";
    if (isDesktop && stdio === null) return { ok: false, problem: { kind: "service", code: "NOT_FOUND" } };
    const created = await api.createAgentKey(name.data);
    if (!created.ok) return created;
    const { key } = created.data;
    return { ok: true, data: isDesktop && stdio !== null ? desktopConfig(stdio, key) : `Authorization: Bearer ${key}` };
  };
  return run(headers, source, make, (text) => text);
}

const REQUEST_GONE = "This request has expired or was already answered. Start again from the app.";
const NEW_AGENT = "new";

function readApproval(form: FormData): ConnectApproval | null {
  const choice = z.string().safeParse(form.get("agent") ?? NEW_AGENT);
  if (!choice.success) return null;
  // An app that is only there for the texts leaves nothing to choose.
  const texts = form.has("asksAboutTexts") ? { answersTexts: form.get("answersTexts") === "yes" } : {};
  if (choice.data !== NEW_AGENT) {
    const agentId = AgentIdSchema.safeParse(choice.data);
    return agentId.success ? { agentId: agentId.data, ...texts } : null;
  }
  const name = AgentNameSchema.safeParse(form.get("name"));
  return name.success ? { name: name.data, ...texts } : null;
}

/** Gives the address that takes the owner back to the app, which then finishes the connection. */
export async function answerConnect(headers: HeaderReader, form: FormData, source: ApiSource): Promise<ActionResult<{ returnTo: string; connected: boolean }>> {
  const id = ConnectIdSchema.safeParse(form.get("requestId"));
  if (!id.success) return refused(REQUEST_GONE);
  if (form.get("answer") !== "connect") return run(headers, source, (api) => api.declineConnect(id.data), ({ returnTo }) => ({ returnTo, connected: false }), REQUEST_GONE);
  const approval = readApproval(form);
  if (approval === null) return refused(NAME_NEEDED);
  return run(headers, source, (api) => api.approveConnect(id.data, approval), ({ returnTo }) => ({ returnTo, connected: true }), REQUEST_GONE);
}
