import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer, request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export const PUBLIC_NAME = "browsernet.test";

export interface Front {
  /** The address that people and agents use. Chrome has to be told where the name leads. */
  url: string;
  /** For programs. Goes the same way as a browser, and checks the certificate. */
  fetch: (url: string | URL, init?: RequestInit) => Promise<Response>;
  /** For programs that check it themselves. */
  certificate: string;
  close(): Promise<void>;
}

/** Stands in for the network in front of a BrowserNet on the internet: it does the HTTPS and says who the visitor is. */
export async function startFront(gatePort: number): Promise<Front> {
  const directory = await mkdtemp(join(tmpdir(), "browsernet-front-"));
  const [keyFile, certFile] = [join(directory, "key.pem"), join(directory, "cert.pem")];
  await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-keyout", keyFile, "-out", certFile, "-subj", `/CN=${PUBLIC_NAME}`, "-addext", `subjectAltName=DNS:${PUBLIC_NAME}`]);
  const [key, cert] = [await readFile(keyFile), await readFile(certFile)];
  await rm(directory, { recursive: true, force: true });

  const server = createServer({ key, cert }, (incoming, response) => {
    const visitor = incoming.socket.remoteAddress ?? "";
    const outgoing = httpRequest({ host: "127.0.0.1", port: gatePort, method: incoming.method, path: incoming.url, agent: false, headers: { ...incoming.headers, "fly-client-ip": visitor, "x-forwarded-for": visitor, "x-forwarded-proto": "https" } }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    outgoing.on("error", () => response.destroy());
    response.once("close", () => outgoing.destroy());
    incoming.pipe(outgoing);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `https://${PUBLIC_NAME}:${port}`,
    certificate: cert.toString(),
    async fetch(url, init) {
      // Reads every kind of header and body that a program can give.
      const asked = new Request(url, init);
      const { pathname, search, host } = new URL(asked.url);
      const body = Buffer.from(await asked.arrayBuffer());
      return new Promise((resolve, reject) => {
        const headers = { ...Object.fromEntries(asked.headers), host, ...(body.length > 0 && { "content-length": String(body.length) }) };
        const outgoing = httpsRequest({ host: "127.0.0.1", port, servername: PUBLIC_NAME, ca: cert, method: asked.method, path: `${pathname}${search}`, headers, agent: false, signal: asked.signal }, (answer) => {
          const chunks: Buffer[] = [];
          answer.on("data", (chunk: Buffer) => chunks.push(chunk));
          answer.on("error", reject);
          answer.on("end", () => {
            const status = answer.statusCode ?? 502;
            const pairs = Object.entries(answer.headers).flatMap(([name, value]) => (value === undefined ? [] : [value].flat().map((single): [string, string] => [name, single])));
            resolve(new Response([204, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers: pairs }));
          });
        });
        outgoing.on("error", reject);
        outgoing.end(body);
      });
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
