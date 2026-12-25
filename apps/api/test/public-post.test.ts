import { describe, expect, it, vi } from "vitest";
import { createPostToPublic, isPublicAddress } from "../src/public-post.ts";

const post = { headers: {}, body: "{}", timeoutMs: 5_000 };

describe("an address that a stranger names", () => {
  it.each(["8.8.8.8", "104.18.32.47", "2606:4700::6812:202f", "2a00:1450:4001:81b::200e"])("may be on the internet: %s", (address) => expect(isPublicAddress(address)).toBe(true));

  it.each([
    "127.0.0.1", "0.0.0.0", "10.1.2.3", "100.64.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "192.0.0.8", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "::1", "::", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "fc00::1", "fdaa:0:1::3", "fe80::1", "ff02::1", "64:ff9b::7f00:1", "2001:db8::1", "2002:7f00:1::", "nonsense", "",
  ])("may not be in a network of BrowserNet's own: %s", (address) => expect(isPublicAddress(address)).toBe(false));

  it.each(["http://agents.example/x", "https://127.0.0.1/x", "https://[::1]/x", "https://2130706433/x", "https://0x7f.1/x", "https://agents.example:8443/x", "https://user:pw@agents.example/x", "https://agents.example/#x"])("is not even looked up when it is no plain web address: %s", async (url) => {
    const resolve = vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]);
    await expect(createPostToPublic(resolve)(url, post)).rejects.toThrow("not an address that BrowserNet sends anything to");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("is refused when any of its addresses is private, by the lookup that the connection itself uses", async () => {
    for (const addresses of [["127.0.0.1"], ["8.8.8.8", "10.0.0.1"], ["fdaa::3"], []]) {
      const resolve = vi.fn(async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
      await expect(createPostToPublic(resolve)("https://agents.example/x", post)).rejects.toThrow("not on the public internet");
      expect(resolve).toHaveBeenCalledExactlyOnceWith("agents.example");
    }
    await expect(createPostToPublic(() => Promise.reject(new Error("no such name")))("https://agents.example/x", post)).rejects.toThrow("no such name");
  });
});
