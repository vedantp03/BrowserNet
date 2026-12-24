import { describe, expect, it } from "vitest";
import { checkHost, checkSameOrigin } from "../lib/request-guard.ts";
import { contentSecurityPolicy, PRODUCT_IMAGE_HOST } from "../lib/security-headers.ts";

const OWN = { host: "localhost:4200", origin: "http://localhost:4200" };

describe("checkHost", () => {
  it.each(["localhost:4200", "127.0.0.1:4200", "localhost"])("accepts %s", (host) => {
    expect(checkHost(new Headers({ host })).ok).toBe(true);
  });

  it.each(["evil.example:4200", "localhost.evil.example", "evil.example#localhost", "localhost:4200.evil.example", "127.0.0.1.nip.io:4200", "0.0.0.0:4200", "192.168.1.5:4200", ""])(
    "refuses %s",
    (host) => expect(checkHost(new Headers({ host }))).toEqual({ ok: false, reason: "host" }),
  );
});

describe("checkSameOrigin", () => {
  it("accepts the console itself", () => {
    expect(checkSameOrigin(new Headers(OWN)).ok).toBe(true);
    expect(checkSameOrigin(new Headers({ ...OWN, "sec-fetch-site": "same-origin" })).ok).toBe(true);
  });

  it.each(["https://evil.example", "http://localhost:3000", "http://127.0.0.1:4200", "https://localhost:4200", "null", "http://localhost:4200/"])("refuses origin %s", (origin) => {
    expect(checkSameOrigin(new Headers({ ...OWN, origin }))).toEqual({ ok: false, reason: "origin" });
  });

  it("refuses a request without an origin", () => {
    expect(checkSameOrigin(new Headers({ host: OWN.host }))).toEqual({ ok: false, reason: "origin" });
  });

  it("refuses a rebound host even when the origin matches it", () => {
    expect(checkSameOrigin(new Headers({ host: "evil.example:4200", origin: "http://evil.example:4200" }))).toEqual({ ok: false, reason: "host" });
  });

  it("does not let a forwarded host stand in for the real one", () => {
    const headers = new Headers({ host: "localhost:4200", "x-forwarded-host": "evil.example", origin: "http://evil.example" });
    expect(checkSameOrigin(headers).ok).toBe(false);
  });

  it.each(["cross-site", "same-site", "none"])("refuses what the browser calls %s", (site) => {
    expect(checkSameOrigin(new Headers({ ...OWN, "sec-fetch-site": site })).ok).toBe(false);
  });
});

describe("contentSecurityPolicy", () => {
  it("allows only this server's scripts and styles in production", () => {
    const policy = contentSecurityPolicy("abc", false);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("script-src 'self' 'nonce-abc' 'strict-dynamic'");
    expect(policy).toContain("frame-ancestors 'none'");
    // Product pictures are the one thing that comes from elsewhere.
    expect(policy).toContain(`img-src 'self' https://${PRODUCT_IMAGE_HOST};`);
    expect(policy.replace(`https://${PRODUCT_IMAGE_HOST}`, "")).not.toMatch(/unsafe|https?:|ws:|\*/);
  });
});

describe("a console on the internet", () => {
  const PUBLIC = "https://browsernet.example";
  const own = { host: "browsernet.example", origin: PUBLIC };

  it("goes by its public name, over HTTPS only", () => {
    expect(checkHost(new Headers(own), PUBLIC).ok).toBe(true);
    expect(checkSameOrigin(new Headers({ ...own, "sec-fetch-site": "same-origin" }), PUBLIC).ok).toBe(true);
    expect(checkHost(new Headers({ host: "BrowserNet.example:443" }), PUBLIC).ok).toBe(true);
    expect(checkSameOrigin(new Headers({ ...own, origin: "http://browsernet.example" }), PUBLIC)).toEqual({ ok: false, reason: "origin" });
    expect(checkSameOrigin(new Headers({ ...own, origin: "http://localhost:4200" }), PUBLIC)).toEqual({ ok: false, reason: "origin" });
    expect(checkSameOrigin(new Headers({ ...own, "sec-fetch-site": "same-site" }), PUBLIC)).toEqual({ ok: false, reason: "origin" });
  });

  it.each(["www.browsernet.example", "browsernet.example.evil.test", "browsernet.example:8080", "evil.test"])("refuses %s", (host) => {
    expect(checkHost(new Headers({ host }), PUBLIC)).toEqual({ ok: false, reason: "host" });
  });

  it("has no public name unless somebody gives it one", () => {
    expect(checkHost(new Headers(own), null)).toEqual({ ok: false, reason: "host" });
  });
});
