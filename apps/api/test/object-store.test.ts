import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Secret } from "@browsernet/contracts";
import { describe, expect, it, onTestFinished } from "vitest";
import { bucketFrom, openBucket, signedHeaders } from "../src/object-store.ts";

const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** The examples in Amazon's own description of the signature. */
describe("the signature", () => {
  const example = { method: "GET", bodyHash: EMPTY, region: "us-east-1", keyId: "AKIAIOSFODNN7EXAMPLE", secretKey: new Secret("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"), at: new Date("2013-05-24T00:00:00Z") };
  it.each([
    ["a file, in part", "https://examplebucket.s3.amazonaws.com/test.txt", { range: "bytes=0-9" }, "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"],
    ["a list", "https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J", {}, "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7"],
    ["a query without a value", "https://examplebucket.s3.amazonaws.com/?lifecycle=", {}, "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543"],
  ])("is right for %s", (_name, url, headers, signature) => {
    expect(signedHeaders({ ...example, url: new URL(url), headers })["authorization"]).toMatch(new RegExp(`Signature=${signature}$`));
  });
});

async function service(answer: (method: string, url: string) => { status: number; body: string }) {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    const { status, body } = answer(request.method ?? "", request.url ?? "");
    request.resume().on("end", () => response.writeHead(status).end(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => void server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return { asked, bucket: openBucket({ endpoint: `http://127.0.0.1:${port}`, region: "auto", bucket: "b", keyId: "id", secretKey: new Secret("do-not-print") }) };
}

describe("the bucket", () => {
  it("lists page after page", async () => {
    const { asked, bucket } = await service((_method, url) => ({
      status: 200,
      body: `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${url.includes("continuation-token") ? "<Contents><Key>a/1</Key></Contents>" : "<Contents><Key>a/2 &amp; more</Key></Contents><NextContinuationToken>x+/=</NextContinuationToken>"}</ListBucketResult>`,
    }));
    expect(await bucket.list("a/")).toEqual(["a/1", "a/2 & more"]);
    expect(asked[1]).toContain("continuation-token=x%2B%2F%3D");
  });

  it("does not believe a list that never ends, or a page that is no list", async () => {
    const endless = await service(() => ({ status: 200, body: "<ListBucketResult><Contents><Key>a/1</Key></Contents><NextContinuationToken>x</NextContinuationToken></ListBucketResult>" }));
    await expect(endless.bucket.list("a/")).rejects.toThrow("does not come to an end");
    expect(endless.asked).toHaveLength(2);
    const page = await service(() => ({ status: 200, body: "<html>Welcome</html>" }));
    await expect(page.bucket.list("a/")).rejects.toThrow("no such storage");
  });

  it("says what went wrong in the service's words, without the rest of its answer", async () => {
    const { bucket } = await service(() => ({ status: 403, body: "<Error><Code>AccessDenied</Code><AWSAccessKeyId>id</AWSAccessKeyId></Error>" }));
    await expect(bucket.put("a/1", Buffer.from("x"))).rejects.toThrow(/^The storage could not save: 403 AccessDenied$/);
    await expect(bucket.list("a/")).rejects.toThrow("could not list");
    await expect(bucket.get("a/1")).rejects.toThrow("could not load");
    await expect(bucket.remove("a/1")).rejects.toThrow("could not delete");
  });

  it("knows the difference between nothing there and no answer", async () => {
    const { bucket } = await service(() => ({ status: 404, body: "" }));
    expect(await bucket.get("a/1")).toBeNull();
    await expect(bucket.remove("a/1")).resolves.toBeUndefined();
  });

  it("is only there with all of its settings", () => {
    const settings = { BUCKET_NAME: "b", AWS_ENDPOINT_URL_S3: "https://fly.storage.tigris.dev", AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "do-not-print" };
    expect(bucketFrom({})).toBeNull();
    expect(bucketFrom(settings)).not.toBeNull();
    for (const name of ["AWS_ENDPOINT_URL_S3", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]) {
      expect(() => bucketFrom({ ...settings, [name]: undefined })).toThrow(name);
      expect(() => bucketFrom({ ...settings, [name]: undefined })).not.toThrow("do-not-print");
    }
    expect(() => bucketFrom({ ...settings, AWS_ENDPOINT_URL_S3: "http://storage.example" })).toThrow("https");
  });
});
