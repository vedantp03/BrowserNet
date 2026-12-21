import { createServer, request as httpRequest } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connect } from "node:net";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";

/**
 * A loopback forward proxy that one browser context sends all its traffic through.
 *
 * Playwright's `context.route` is not enough on its own: its handler runs only for the first URL of a
 * redirect chain, so a 307 could carry a card to any origin. Here every hop, socket and worker is checked.
 */
export interface Egress {
  readonly url: string;
  close(): Promise<void>;
}

const HOP_BY_HOP = new Set(["connection", "proxy-connection", "keep-alive", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);

function endToEndHeaders(raw: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i] ?? "";
    if (!HOP_BY_HOP.has(name.toLowerCase())) kept.push(name, raw[i + 1] ?? "");
  }
  return kept;
}

function authority(url: URL): string {
  return `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
}

const unbracketed = (hostname: string) => hostname.replace(/^\[|\]$/g, "");

export async function startEgress(allowedOrigins: ReadonlySet<string>): Promise<Egress> {
  const allowedAuthorities = new Set([...allowedOrigins].map((origin) => authority(new URL(origin))));
  const clients = new Set<Socket>();

  // A refusal drops the connection instead of answering, because the browser would show an answer
  // as if it came from the refused site.
  function forward(req: IncomingMessage, res: ServerResponse): void {
    const target = req.url && URL.canParse(req.url) ? new URL(req.url) : null;
    if (!target || !allowedOrigins.has(target.origin)) {
      req.socket.destroy();
      return;
    }
    const chunked = req.headers["transfer-encoding"] !== undefined;
    const upstream = httpRequest({
      host: unbracketed(target.hostname),
      port: target.port || 80,
      method: req.method,
      path: target.pathname + target.search,
      headers: [...endToEndHeaders(req.rawHeaders), "Connection", "close", ...(chunked ? ["Transfer-Encoding", "chunked"] : [])],
      agent: false,
    });
    upstream.on("response", (answer) => {
      answer.on("error", () => res.destroy());
      res.writeHead(answer.statusCode ?? 502, [...endToEndHeaders(answer.rawHeaders), "Connection", "close"]);
      answer.pipe(res);
    });
    // Chrome resends a request, POST included, when the connection drops before any answer. A 502 stops that.
    upstream.on("error", () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502, { Connection: "close", "Content-Length": "0" }).end();
    });
    req.on("error", () => upstream.destroy());
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  }

  // Chrome tunnels both HTTPS and WebSockets, so this is also where sockets to other origins stop.
  function tunnel(req: IncomingMessage, client: Duplex, head: Buffer): void {
    client.on("error", () => client.destroy());
    const target = URL.canParse(`http://${req.url}`) ? new URL(`http://${req.url}`) : null;
    if (!target || !allowedAuthorities.has(authority(target))) {
      client.destroy();
      return;
    }
    const upstream = connect({ host: unbracketed(target.hostname), port: Number(target.port || 80) });
    client.on("close", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    upstream.on("close", () => client.destroy());
    upstream.on("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
  }

  const server = createServer(forward);
  server.on("connect", tunnel);
  server.on("clientError", (_error, socket) => socket.destroy());
  server.on("connection", (socket) => {
    clients.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => clients.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The egress proxy has no port");

  let closing: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close() {
      closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const client of clients) client.destroy();
      });
      return closing;
    },
  };
}
