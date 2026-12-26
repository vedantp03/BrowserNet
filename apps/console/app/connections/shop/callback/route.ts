import { SignInAnswerSchema } from "@browsernet/contracts";
import type { NextRequest } from "next/server";
import { connect } from "@/lib/server.ts";

/**
 * Where Shop sends the owner's browser after its page. Another site can send it here too, so everything
 * depends on `state`: BrowserNet drops an answer that does not belong to the sign-in that the owner started.
 * How it went is on Shop's own page here. The redirect also takes the code out of the address.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const { state, code, error } = Object.fromEntries(request.nextUrl.searchParams);
  const answer = SignInAnswerSchema.safeParse(error === undefined ? { state, code } : { state, error });
  if (answer.success) {
    const connection = await connect();
    if (connection.ok) await connection.api.finishStore(answer.data);
  }
  return new Response(null, { status: 303, headers: { location: "/connections/shop", "cache-control": "no-store" } });
}
