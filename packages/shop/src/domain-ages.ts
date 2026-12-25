import { BROWSERNET_USER_AGENT, fetchWhole } from "@browsernet/contracts";
import { z } from "zod";

/** Which registry answers for which endings, as IANA publishes it. */
const DIRECTORY_URL = "https://data.iana.org/rdap/dns.json";
const DIRECTORY_TTL_MS = 24 * 60 * 60_000;
const TIMEOUT_MS = 6_000;
const MAX_BYTES = 2_000_000;
/** One that keeps failing is left alone for a while, so that nobody waits for it again and again. */
const MAX_FAILURES = 3;
const REST_MS = 30_000;
/** A domain that somebody else took over after it had run out is as old as that. */
const BEGINNINGS = new Set(["registration", "reregistration"]);

const DirectorySchema = z.object({ services: z.array(z.tuple([z.array(z.string()), z.array(z.string())])) });
const DomainSchema = z.object({ events: z.array(z.object({ eventAction: z.string(), eventDate: z.string() })).default([]) });

/** When a domain was registered, in milliseconds. Null when its registry does not say. Throws when that cannot be asked right now. */
export type DomainAges = (domain: string) => Promise<number | null>;

/** Asks the registries themselves (RDAP, RFC 9083). They want no key and learn nothing but the store's domain. */
export function createDomainAges({ fetch: send = fetch, clock = Date.now }: { fetch?: typeof fetch; clock?: () => number } = {}): DomainAges {
  let directory: { at: number; servers: Promise<Map<string, string>> } | null = null;
  const failures = new Map<string, { count: number; at: number }>();

  async function read(url: string): Promise<unknown> {
    const { status, body } = await fetchWhole(url, { redirect: "error", timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES, headers: { accept: "application/rdap+json, application/json", "user-agent": BROWSERNET_USER_AGENT } }, send);
    if (status === 404) return null;
    if (status !== 200) throw new Error(`The registry answered ${status}`);
    return JSON.parse(body.toString("utf8"));
  }

  async function loadServers(): Promise<Map<string, string>> {
    const { services } = DirectorySchema.parse(await read(DIRECTORY_URL));
    return new Map(
      services.flatMap(([endings, urls]) => {
        const url = urls.find((candidate) => candidate.startsWith("https://"));
        return url === undefined ? [] : endings.map((ending): [string, string] => [ending.toLowerCase(), url.endsWith("/") ? url : `${url}/`]);
      }),
    );
  }

  function servers(): Promise<Map<string, string>> {
    if (directory !== null && clock() - directory.at < DIRECTORY_TTL_MS) return directory.servers;
    const before = directory;
    // The list changes rarely, so an old one is better than none.
    const next = { at: clock(), servers: before === null ? loadServers() : loadServers().catch(() => before.servers) };
    directory = next;
    next.servers.catch(() => {
      if (directory === next) directory = null;
    });
    return next.servers;
  }

  return async (domain) => {
    const server = (await servers()).get(domain.slice(domain.lastIndexOf(".") + 1));
    if (server === undefined) return null;
    const failed = failures.get(server);
    if (failed !== undefined && failed.count >= MAX_FAILURES && clock() - failed.at < REST_MS) throw new Error("The registry does not answer");
    const answer = await read(`${server}domain/${encodeURIComponent(domain)}`).catch((error: unknown) => {
      failures.set(server, { count: (failures.get(server)?.count ?? 0) + 1, at: clock() });
      throw error;
    });
    failures.delete(server);
    if (answer === null) return null;
    const dates = DomainSchema.parse(answer).events.flatMap(({ eventAction, eventDate }) => (BEGINNINGS.has(eventAction) ? [Date.parse(eventDate)] : []));
    const at = Math.max(...dates);
    return Number.isFinite(at) ? at : null;
  };
}
