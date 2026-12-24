import { createHash, createHmac } from "node:crypto";
import { OriginSchema, Secret } from "@browsernet/contracts";
import { z } from "zod";

/** A bucket at any service that speaks Amazon's S3 protocol. */
export interface BucketOptions {
  /** Such as https://fly.storage.tigris.dev. */
  endpoint: string;
  region: string;
  bucket: string;
  keyId: string;
  secretKey: Secret;
  clock?: () => number;
}

export interface Bucket {
  put(name: string, body: Buffer, signal?: AbortSignal): Promise<void>;
  /** Null when there is nothing under this name. */
  get(name: string, signal?: AbortSignal): Promise<Buffer | null>;
  /** All names that begin with this, in alphabetical order. */
  list(prefix: string, signal?: AbortSignal): Promise<string[]>;
  remove(name: string, signal?: AbortSignal): Promise<void>;
}

/** The names that Fly.io gives them when it makes a bucket for an app. */
const BucketSettingsSchema = z.object({
  BUCKET_NAME: z.string().trim().min(1),
  AWS_ENDPOINT_URL_S3: OriginSchema,
  AWS_ACCESS_KEY_ID: z.string().trim().min(1),
  AWS_SECRET_ACCESS_KEY: z.string().trim().min(1),
  AWS_REGION: z.string().trim().min(1).default("auto"),
});

const TIMEOUT_MS = 120_000;
const SERVICE = "s3";
const ALGORITHM = "AWS4-HMAC-SHA256";

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data, "utf8").digest();
/** Everything but letters, digits, "-", "_", "." and "~", as the signature wants it. */
const encode = (text: string): string => encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/** What a request has to say about itself. Follows "Signature Version 4" as Amazon describes it. */
export function signedHeaders({ method, url, headers, bodyHash, region, keyId, secretKey, at }: { method: string; url: URL; headers: Record<string, string>; bodyHash: string; region: string; keyId: string; secretKey: Secret; at: Date }): Record<string, string> {
  const time = at.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = time.slice(0, 8);
  const all: Record<string, string> = { ...headers, host: url.host, "x-amz-content-sha256": bodyHash, "x-amz-date": time };
  const names = Object.keys(all).toSorted();
  // By name first. "a-b" comes after "a", although "-" comes before "=".
  const query = [...url.searchParams]
    .map(([name, value]) => [encode(name), encode(value)] as const)
    .toSorted(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
    .map((pair) => pair.join("="))
    .join("&");
  const canonical = [method, url.pathname, query, ...names.map((name) => `${name}:${(all[name] ?? "").trim()}`), "", names.join(";"), bodyHash].join("\n");
  const scope = `${day}/${region}/${SERVICE}/aws4_request`;
  const key = [region, SERVICE, "aws4_request"].reduce<Buffer>((from, part) => hmac(from, part), hmac(`AWS4${secretKey.reveal()}`, day));
  const signature = hmac(key, [ALGORITHM, time, scope, sha256(canonical)].join("\n")).toString("hex");
  const { host: _, ...sent } = all;
  return { ...sent, authorization: `${ALGORITHM} Credential=${keyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

const unescapeXml = (text: string): string => text.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, (whole, name: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[name] ?? (name.startsWith("#") ? String.fromCodePoint(Number(name.slice(1))) : whole));

export function openBucket({ endpoint, region, bucket, keyId, secretKey, clock = Date.now }: BucketOptions): Bucket {
  async function ask(method: "GET" | "PUT" | "DELETE", name: string, { query = {}, body, signal }: { query?: Record<string, string>; body?: Buffer; signal?: AbortSignal | undefined } = {}): Promise<Response> {
    const url = new URL(`${endpoint}/${encode(bucket)}/${name.split("/").map(encode).join("/")}`);
    // Not through `searchParams`, which writes a space as "+". The signature is about "%20".
    url.search = Object.entries(query).map((pair) => pair.map(encode).join("=")).join("&");
    const headers = signedHeaders({ method, url, headers: {}, bodyHash: sha256(body ?? ""), region, keyId, secretKey, at: new Date(clock()) });
    return fetch(url, { method, headers, redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(signal ? [signal] : [])]), ...(body && { body: new Uint8Array(body) }) });
  }

  /** The service's own code for what is wrong, such as AccessDenied. Its whole answer can repeat the request. */
  async function failure(what: string, response: Response): Promise<Error> {
    const code = /<Code>([A-Za-z0-9.]{1,60})<\/Code>/.exec(await response.text().catch(() => ""))?.[1];
    return new Error(`The storage could not ${what}: ${response.status}${code === undefined ? "" : ` ${code}`}`);
  }

  return {
    async put(name, body, signal) {
      const response = await ask("PUT", name, { body, signal });
      if (!response.ok) throw await failure("save", response);
      await response.body?.cancel();
    },
    async get(name, signal) {
      const response = await ask("GET", name, { signal });
      if (response.status === 404) return null;
      if (!response.ok) throw await failure("load", response);
      return Buffer.from(await response.arrayBuffer());
    },
    async list(prefix, signal) {
      const names: string[] = [];
      const seen = new Set<string>();
      for (let next: string | undefined; ; ) {
        const response = await ask("GET", "", { query: { "list-type": "2", prefix, ...(next !== undefined && { "continuation-token": next }) }, signal });
        if (!response.ok) throw await failure("list", response);
        const xml = await response.text();
        // A wrong address can also answer, with some page.
        if (!xml.includes("<ListBucketResult")) throw new Error("The storage could not list: what answers there is no such storage");
        names.push(...[...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map(([, name = ""]) => unescapeXml(name)));
        const token = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1];
        if (token === undefined) return names.toSorted();
        if (seen.has(token)) throw new Error("The storage could not list: it does not come to an end");
        seen.add(token);
        next = unescapeXml(token);
      }
    },
    async remove(name, signal) {
      const response = await ask("DELETE", name, { signal });
      if (!response.ok && response.status !== 404) throw await failure("delete", response);
      await response.body?.cancel();
    },
  };
}

/** Null when the settings name no bucket. Throws when something about it is missing. */
export function bucketFrom(settings: Record<string, string | undefined>): Bucket | null {
  if (settings["BUCKET_NAME"] === undefined) return null;
  const parsed = BucketSettingsSchema.safeParse(settings);
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  const { BUCKET_NAME: bucket, AWS_ENDPOINT_URL_S3: endpoint, AWS_REGION: region, AWS_ACCESS_KEY_ID: keyId, AWS_SECRET_ACCESS_KEY: secretKey } = parsed.data;
  return openBucket({ endpoint, region, bucket, keyId, secretKey: new Secret(secretKey) });
}
