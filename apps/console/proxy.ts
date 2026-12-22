import { CONSOLE_CHALLENGE, CONSOLE_ENTRANCE, isConsoleLogin } from "@browsernet/contracts/console-key";
import { type NextRequest, NextResponse } from "next/server";
import { entrancePage, lockedPage } from "./lib/access.ts";
import { loadConfig } from "./lib/config.ts";
import { checkHost, checkSameOrigin } from "./lib/request-guard.ts";
import { contentSecurityPolicy, STATIC_SECURITY_HEADERS } from "./lib/security-headers.ts";

type Admission = "in" | "locked" | "entrance";

async function admit(request: NextRequest): Promise<Admission> {
  const loaded = await loadConfig(process.env, process.cwd());
  // Without the owner's token there is no password to compare with, and also nothing to protect: every page only says so.
  if (loaded.ok && !isConsoleLogin(request.headers.get("authorization"), loaded.config.ownerToken.reveal())) return "locked";
  return request.nextUrl.pathname === CONSOLE_ENTRANCE ? "entrance" : "in";
}

const html = (body: string, status: number, headers: Record<string, string> = {}) =>
  new NextResponse(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers } });

/** Runs on every request, static files included. Whatever reaches the API repeats the password check, and the server actions repeat the origin check. */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  const policy = contentSecurityPolicy(nonce, process.env.NODE_ENV === "development");

  const reads = request.method === "GET" || request.method === "HEAD";
  const guard = reads ? checkHost(request.headers) : checkSameOrigin(request.headers);

  let response: NextResponse;
  const admission = guard.ok ? await admit(request) : null;
  if (admission === "locked") {
    response = html(lockedPage(nonce), 401, { "www-authenticate": CONSOLE_CHALLENGE });
  } else if (admission === "entrance") {
    response = html(entrancePage(nonce, request.headers.get("host") ?? ""), 200);
  } else if (guard.ok) {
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
