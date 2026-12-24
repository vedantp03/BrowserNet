import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { expect, it, onTestFinished } from "vitest";
import { fetchWhole } from "../src/index.ts";

async function serve(answer: RequestListener): Promise<{ url: string; closed: Promise<void> }> {
  let onClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => (onClosed = resolve));
  const server = createServer((request, response) => {
    response.once("close", onClosed);
    answer(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => void server.close(() => undefined).closeAllConnections());
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { url: `http://127.0.0.1:${address.port}/`, closed };
}

const trickle: RequestListener = (_request, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  const timer = setInterval(() => response.write(" "), 5);
  response.once("close", () => clearInterval(timer));
};

/** Node forgets a signal that nothing holds on to when it collects garbage, as a busy server does all the time. */
function collectGarbage(): void {
  setFlagsFromString("--expose-gc");
  const collect: unknown = runInNewContext("gc");
  const timer = setInterval(() => typeof collect === "function" && collect(), 10);
  onTestFinished(() => clearInterval(timer));
}

it("gives the whole answer", async () => {
  const { url } = await serve((request, response) => void response.writeHead(201, { "x-from": "here" }).end(`${request.method} ${"é".repeat(100_000)}`));
  const answer = await fetchWhole(url, { method: "POST", timeoutMs: 10_000 });
  expect(answer).toMatchObject({ status: 201, ok: true });
  expect(answer.headers.get("x-from")).toBe("here");
  expect(answer.body.toString("utf8")).toBe(`POST ${"é".repeat(100_000)}`);
});

it("does not wait longer than told for a body that trickles in, and hangs up", async () => {
  collectGarbage();
  const { url, closed } = await serve(trickle);
  await expect(fetchWhole(url, { timeoutMs: 300 })).rejects.toThrow("The answer took too long");
  await closed;
});

it("stops when it is told to, before and in the middle of an answer", async () => {
  collectGarbage();
  const { url, closed } = await serve(trickle);
  const stop = new AbortController();
  const answer = fetchWhole(url, { timeoutMs: 60_000, signal: stop.signal });
  setTimeout(() => stop.abort(new Error("enough")), 200);
  await expect(answer).rejects.toThrow("enough");
  await closed;
  await expect(fetchWhole(url, { timeoutMs: 60_000, signal: stop.signal })).rejects.toThrow("enough");
});

it("takes no more than it was told to", async () => {
  const { url, closed } = await serve((_request, response) => {
    response.writeHead(200);
    const push = (): void => {
      while (!response.destroyed && response.write(Buffer.alloc(65_536)));
    };
    response.on("drain", push);
    push();
  });
  await expect(fetchWhole(url, { timeoutMs: 60_000, maxBytes: 1_000_000 })).rejects.toThrow("The answer is too large");
  await closed;
});
