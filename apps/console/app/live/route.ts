import type { NextRequest } from "next/server";
import { PurchaseIdSchema } from "@/lib/api.ts";
import type { Problem } from "@/lib/copy.ts";
import { accountVersion, connectionsVersion, listVersion, needsWaking, textsVersion, versionOf } from "@/lib/purchases.ts";
import { loadAccount, loadAgents, loadPurchase, loadPurchases, loadStoreAccount, loadTextHelpers, loadTexts } from "@/lib/server.ts";

const answer = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

const failed = (problems: { ok: boolean; problem?: Problem }[]) => (problems.some(({ problem }) => problem?.kind === "signed_out") ? answer("signed out", 401) : answer("unavailable", 503));

/** Answers "has anything changed?" with a fingerprint. The page then asks Next to render itself again. */
export async function GET(request: NextRequest): Promise<Response> {
  if (request.nextUrl.searchParams.has("connections")) {
    const [agents, account] = await Promise.all([loadAgents(), loadStoreAccount()]);
    return agents.ok && account.ok ? answer(connectionsVersion(agents.data, account.data)) : failed([agents, account]);
  }
  if (request.nextUrl.searchParams.has("shop")) {
    const account = await loadStoreAccount();
    return account.ok ? answer(connectionsVersion([], account.data)) : failed([account]);
  }
  if (request.nextUrl.searchParams.has("texts")) {
    const [texts, account, helpers] = await Promise.all([loadTexts(), loadStoreAccount(), loadTextHelpers()]);
    return texts.ok && account.ok && helpers.ok ? answer(textsVersion(texts.data, account.data, helpers.data)) : failed([texts, account, helpers]);
  }
  if (request.nextUrl.searchParams.has("account")) {
    const account = await loadAccount();
    return account.ok ? answer(accountVersion(account.data)) : failed([account]);
  }
  const requested = request.nextUrl.searchParams.get("purchase");
  if (requested === null) {
    const [loaded, account, agents, helpers] = await Promise.all([loadPurchases(), loadStoreAccount(), loadAgents(), loadTextHelpers()]);
    return loaded.ok && account.ok && agents.ok && helpers.ok ? answer(listVersion([...loaded.data.open, ...loaded.data.finished], account.data, agents.data, needsWaking(helpers.data))) : failed([loaded, account, agents, helpers]);
  }
  const id = PurchaseIdSchema.safeParse(requested);
  if (!id.success) return answer("unknown", 404);
  const loaded = await loadPurchase(id.data);
  return loaded.ok ? answer(versionOf(loaded.data)) : failed([loaded]);
}
