import { type NextRequest, NextResponse } from "next/server";
import { checkHost, checkSameOrigin } from "./lib/request-guard.ts";
import { contentSecurityPolicy, STATIC_SECURITY_HEADERS } from "./lib/security-headers.ts";

/** Runs on every request, static files included. The server actions repeat the origin check themselves. */
export function proxy(request: NextRequest): NextResponse {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  const policy = contentSecurityPolicy(nonce, process.env.NODE_ENV === "development");

  const reads = request.method === "GET" || request.method === "HEAD";
  const guard = reads ? checkHost(request.headers) : checkSameOrigin(request.headers);

  let response: NextResponse;
  if (guard.ok) {
    // Next reads the nonce from the request's policy and puts it on its own scripts.
    const headers = new Headers(request.headers);
    headers.set("Content-Security-Policy", policy);
    response = NextResponse.next({ request: { headers } });
  } else {
    const text =
      guard.reason === "host"
        ? "Open the BrowserNet console at http://localhost with its port. Other names are refused."
        : "This request did not come from the BrowserNet console, so it was refused.";
    response = new NextResponse(text, { status: guard.reason === "host" ? 421 : 403 });
  }

  response.headers.set("Content-Security-Policy", policy);
  for (const [name, value] of Object.entries(STATIC_SECURITY_HEADERS)) response.headers.set(name, value);
  return response;
}
