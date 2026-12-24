import { signInVersion } from "@/lib/purchases.ts";
import { loadSignIn } from "@/lib/server.ts";

/** Like /live, for a browser that is not signed in yet. */
export async function GET(): Promise<Response> {
  const signIn = await loadSignIn();
  return new Response(signIn.ok ? signInVersion(signIn.data) : "unavailable", { status: signIn.ok ? 200 : 503, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}
