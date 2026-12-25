import type { LookupAddress } from "node:dns";
import { Resolver } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { BROWSERNET_USER_AGENT } from "@browsernet/contracts";

const MAX_ANSWER_BYTES = 16_384;
const DNS_TIMEOUT_MS = 2_000;

const reserved = new BlockList();
for (const range of ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3"]) {
  const [net = "", bits] = range.split("/");
  reserved.addSubnet(net, Number(bits), "ipv4");
}
/** Everything else in IPv6 is private, special or not given out. */
const global = new BlockList();
global.addSubnet("2000::", 3, "ipv6");
/** Parts of it that lead somewhere else or nowhere. */
const special = new BlockList();
for (const range of ["2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"]) {
  const [net = "", bits] = range.split("/");
  special.addSubnet(net, Number(bits), "ipv6");
}

export const isPublicAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 4) return !reserved.check(address, "ipv4");
  return family === 6 && global.check(address, "ipv6") && !special.check(address, "ipv6");
};

export interface PublicPost {
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}
export type PostToPublic = (url: string, post: PublicPost) => Promise<{ status: number; body: string }>;

/** Not `dns.lookup`: that has only a few threads for the whole program, and a slow name would keep one busy. */
async function resolveAll(host: string): Promise<LookupAddress[]> {
  const resolver = new Resolver({ timeout: DNS_TIMEOUT_MS, tries: 2 });
  const [four, six] = await Promise.all([resolver.resolve4(host).catch(() => []), resolver.resolve6(host).catch(() => [])]);
  return [...four.map((address) => ({ address, family: 4 })), ...six.map((address) => ({ address, family: 6 }))];
}

/**
 * Sends something to an address that a stranger has named. It must not reach the network that BrowserNet
 * itself is in, so the connection goes to the very address that was checked, and never on to another one.
 */
export function createPostToPublic(resolve: (host: string) => Promise<LookupAddress[]> = resolveAll): PostToPublic {
  return (address, { headers, body, timeoutMs }) =>
    new Promise((done, fail) => {
      const url = new URL(address);
      const host = url.hostname.replace(/^\[|\]$/g, "");
      // Node does not look up a bare address, so nothing would check it.
      if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.hash !== "" || url.port !== "" || isIP(host) !== 0) return fail(new Error("This is not an address that BrowserNet sends anything to"));
      const sent = request(url, {
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
        headers: { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(body), "user-agent": BROWSERNET_USER_AGENT },
        lookup: (name, { all }, found) => {
          resolve(name).then(
            (addresses) => {
              const [first] = addresses;
              if (first === undefined || !addresses.every((candidate) => isPublicAddress(candidate.address))) return found(new Error("This address is not on the public internet"), "", 4);
              if (all === true) return found(null, addresses);
              return found(null, first.address, first.family);
            },
            (error: unknown) => found(error instanceof Error ? error : new Error("The address could not be looked up"), "", 4),
          );
        },
      });
      sent.once("error", fail);
      // Also after an answer that is none, such as one that wants to speak something else than HTTP.
      sent.once("close", () => fail(new Error("The connection ended without an answer")));
      sent.once("response", (answer) => {
        const parts: Buffer[] = [];
        let size = 0;
        answer.on("data", (part: Buffer) => {
          size += part.byteLength;
          if (size > MAX_ANSWER_BYTES) sent.destroy(new Error("The answer is too large"));
          else parts.push(part);
        });
        answer.once("error", fail);
        answer.once("end", () => done({ status: answer.statusCode ?? 0, body: Buffer.concat(parts).toString("utf8") }));
      });
      sent.end(body);
    });
}
