import type { NextRequest } from "next/server";
import { PurchaseIdSchema } from "@/lib/api.ts";
import { connectionsVersion, listVersion, textsVersion, versionOf } from "@/lib/purchases.ts";
import { loadAgents, loadPurchase, loadPurchases, loadStoreAccount, loadTexts } from "@/lib/server.ts";

const answer = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

/** Answers "has anything changed?" with a fingerprint. The page then asks Next to render itself again. */
export async function GET(request: NextRequest): Promise<Response> {
  if (request.nextUrl.searchParams.has("connections")) {
    const [agents, account] = await Promise.all([loadAgents(), loadStoreAccount()]);
    return agents.ok && account.ok ? answer(connectionsVersion(agents.data, account.data)) : answer("unavailable", 503);
  }
  if (request.nextUrl.searchParams.has("texts")) {
    const [texts, account] = await Promise.all([loadTexts(), loadStoreAccount()]);
    return texts.ok && account.ok ? answer(textsVersion(texts.data, account.data)) : answer("unavailable", 503);
  }
  const requested = request.nextUrl.searchParams.get("purchase");
  if (requested === null) {
    const [loaded, account] = await Promise.all([loadPurchases(), loadStoreAccount()]);
    return loaded.ok && account.ok ? answer(listVersion([...loaded.data.open, ...loaded.data.finished], account.data)) : answer("unavailable", 503);
  }
  const id = PurchaseIdSchema.safeParse(requested);
  if (!id.success) return answer("unknown", 404);
  const loaded = await loadPurchase(id.data);
  return loaded.ok ? answer(versionOf(loaded.data)) : answer("unavailable", 503);
}
