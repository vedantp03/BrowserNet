import { CONSOLE_CHALLENGE, CONSOLE_ENTRANCE, isConsoleLogin } from "@browsernet/contracts/console-key";
import { type NextRequest, NextResponse } from "next/server";
import { entrancePage, lockedPage } from "./lib/access.ts";
import { loadConfig } from "./lib/config.ts";
import { checkHost, checkSameOrigin, ownOrigin, publicUrl } from "./lib/request-guard.ts";
import { contentSecurityPolicy, STATIC_SECURITY_HEADERS } from "./lib/security-headers.ts";
import { PATH_HEADER, readSession, SESSION_COOKIE, SIGN_IN_PATH, signInAddress } from "./lib/session.ts";

type Admission = "in" | "locked" | "entrance" | "signed_out";

/** Pages for people who are not signed in, and what those load. */
const OPEN_TO_ALL = /^\/(?:sign-in(?:\/|$)|_next\/|icon\.svg$)/;

async function admit(request: NextRequest): Promise<Admission> {
  const loaded = await loadConfig(process.env, process.cwd());
  const config = loaded.ok ? loaded.config : null;
  if (config?.signIn === "phone") {
    // Only whether there is a session. The API says whether it is good, and each page asks it.
    return OPEN_TO_ALL.test(request.nextUrl.pathname) || readSession(request.cookies.get(SESSION_COOKIE)?.value) !== null ? "in" : "signed_out";
  }
  // Without the owner's token there is no password to compare with, and also nothing to protect: every page only says so.
  if (config !== null && !isConsoleLogin(request.headers.get("authorization"), config.ownerToken.reveal())) return "locked";
  return request.nextUrl.pathname === CONSOLE_ENTRANCE ? "entrance" : "in";
}

const html = (body: string, status: number, headers: Record<string, string> = {}) =>
  new NextResponse(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers } });

/** Runs on every request, static files included. Whatever reaches the API repeats the check of the password or the session, and the server actions repeat the origin check. */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  const policy = contentSecurityPolicy(nonce, process.env.NODE_ENV === "development");

  const { pathname, search } = request.nextUrl;
  const reads = request.method === "GET" || request.method === "HEAD";
  const guard = reads ? checkHost(request.headers) : checkSameOrigin(request.headers);

  let response: NextResponse;
  const admission = guard.ok ? await admit(request) : null;
  if (admission === "locked") {
    response = html(lockedPage(nonce), 401, { "www-authenticate": CONSOLE_CHALLENGE });
  } else if (admission === "entrance") {
    response = html(entrancePage(nonce, request.headers.get("host") ?? ""), 200);
  } else if (admission === "signed_out" && reads) {
    // A page that is open already asks for news under /live, and then has to load again as a whole.
    response = pathname === "/live" ? new NextResponse("signed out", { status: 401 }) : NextResponse.redirect(new URL(signInAddress(SIGN_IN_PATH, `${pathname}${search}`), ownOrigin(request.headers) ?? request.nextUrl), 303);
  } else if (guard.ok) {
    // Next reads the nonce from the request's policy and puts it on its own scripts.
    const headers = new Headers(request.headers);
    headers.set("Content-Security-Policy", policy);
    headers.set(PATH_HEADER, `${pathname}${search}`);
    response = NextResponse.next({ request: { headers } });
  } else {
    const text =
      guard.reason === "host"
        ? `Open the BrowserNet console at ${publicUrl() ?? "http://localhost with its port"}. Other names are refused.`
        : "This request did not come from the BrowserNet console, so it was refused.";
    response = new NextResponse(text, { status: guard.reason === "host" ? 421 : 403 });
  }

  response.headers.set("Content-Security-Policy", policy);
  for (const [name, value] of Object.entries(STATIC_SECURITY_HEADERS)) response.headers.set(name, value);
  return response;
}
