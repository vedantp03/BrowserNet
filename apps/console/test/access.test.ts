import { CONSOLE_CHALLENGE, consolePassword } from "@browsernet/contracts/console-key";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proxy } from "../proxy.ts";

const TOKEN = "bn_owner_a_token_for_tests_only_0123456789";
const basic = (password: string): string => `Basic ${Buffer.from(`owner:${password}`).toString("base64")}`;

function send(path: string, headers: Record<string, string> = {}, method = "GET") {
  return proxy(new NextRequest(`http://localhost:4200${path}`, { method, headers: { host: "localhost:4200", ...headers } }));
}
/** Next marks a request that it goes on to answer itself. */
const passed = (response: Response): boolean => response.headers.get("x-middleware-next") === "1";

describe("the console's door", () => {
  beforeEach(() => void vi.stubEnv("BROWSERNET_OWNER_TOKEN", TOKEN));
  afterEach(() => void vi.unstubAllEnvs());

  it.each(["/", "/purchases/pur_1", "/connections", "/connect/x", "/live", "/metrics", "/icon.svg", "/_next/static/chunks/main.js", "/enter"])("is locked at %s", async (path) => {
    for (const authorization of [undefined, basic("wrong"), basic(TOKEN), `Bearer ${TOKEN}`]) {
      const response = await send(path, authorization === undefined ? {} : { authorization });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe(CONSOLE_CHALLENGE);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.text();
      expect(body).toContain("The console needs its password");
      expect(body).not.toMatch(new RegExp(`${TOKEN}|${consolePassword(TOKEN)}`));
    }
  });

  it("is locked for a program that writes its own Origin header", async () => {
    const forged = { origin: "http://localhost:4200", "sec-fetch-site": "same-origin", "next-action": "00" };
    expect((await send("/purchases/pur_1", forged, "POST")).status).toBe(401);
    expect(passed(await send("/purchases/pur_1", { ...forged, authorization: basic(consolePassword(TOKEN)) }, "POST"))).toBe(true);
  });

  it("opens with the password, which does not replace the other checks", async () => {
    const authorization = basic(consolePassword(TOKEN));
    expect(passed(await send("/", { authorization }))).toBe(true);
    expect((await send("/", { authorization, host: "evil.example" })).status).toBe(421);
    expect((await send("/", { authorization, origin: "https://evil.example" }, "POST")).status).toBe(403);
  });

  it("leads from the address with the password to the plain one", async () => {
    const response = await send("/enter", { authorization: basic(consolePassword(TOKEN)) });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('content="0;url=http://localhost:4200/"');
  });
});
