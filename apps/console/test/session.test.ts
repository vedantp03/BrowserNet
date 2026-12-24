import { describe, expect, it } from "vitest";
import { describeBrowser, pageAfter, readSession, readSignInId, SESSION_COOKIE_SETTINGS, signInAddress } from "../lib/session.ts";

describe("the page after signing in", () => {
  it.each(["/", "/connect/abc", "/connections/shop/callback?state=s&code=c", "/purchases/pur_1"])("is %s", (path) => {
    expect(pageAfter(path)).toBe(path);
    expect(new URL(signInAddress("/sign-in", path), "http://localhost:4200").searchParams.get("next") ?? "/").toBe(path);
  });

  it.each([
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "/\t/evil.example",
    "/.//evil.example",
    "/x/..//evil.example",
    "/%2e//evil.example",
    "javascript:alert(1)",
    "evil.example",
    "",
    " /account",
    undefined,
    null,
    ["/account"],
    "/sign-in",
    "/sign-in/code?next=/x",
  ])("is the start page for %j", (path) => {
    expect(pageAfter(path)).toBe("/");
    expect(signInAddress("/sign-in", path)).toBe("/sign-in");
  });

  it("is remembered together with the invitation", () => {
    expect(signInAddress("/sign-in", "/connect/abc", " ab-cd ")).toBe("/sign-in?invitation=ab-cd&next=%2Fconnect%2Fabc");
    expect(signInAddress("/sign-in", "/", "a&next=//evil.example")).toBe("/sign-in?invitation=a%26next%3D%2F%2Fevil.example");
    for (const none of [undefined, null, "", "  ", ["a", "b"]]) expect(signInAddress("/sign-in", "/", none)).toBe("/sign-in");
  });
});

describe("what a browser keeps", () => {
  it("is only read when it looks like what BrowserNet gave out", () => {
    const token = `bn_session_${"a".repeat(43)}`;
    expect(readSession(token)?.reveal()).toBe(token);
    for (const other of [undefined, "", "bn_owner_x", `${token}x`, `${token}\n`, `Bearer ${token}`]) expect(readSession(other)).toBeNull();
    expect(readSignInId("a".repeat(43))).toBe("a".repeat(43));
    for (const other of [undefined, "", "../v1", "a".repeat(44)]) expect(readSignInId(other)).toBeNull();
  });

  it("is out of reach for scripts and for what other sites send", () => {
    expect(SESSION_COOKIE_SETTINGS).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/" });
  });
});

describe("the name of a browser", () => {
  it.each([
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1", "Safari on iPhone"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0 Mobile/15E148 Safari/604.1", "Chrome on iPhone"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36", "Chrome on Mac"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0", "Edge on Windows"],
    ["Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0", "Firefox on Linux"],
    ["curl/8.0", null],
    [null, null],
  ])("of %s", (agent, name) => expect(describeBrowser(agent)).toBe(name));
});
