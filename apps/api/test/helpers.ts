import { type IncomingHttpHeaders, request } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { onTestFinished } from "vitest";
import { createApi } from "../src/api.ts";
import { createFakeService, type FakeService } from "./fake-service.ts";

export const OWNER_TOKEN = "owner-token-for-tests";
export const AGENT_KEY = "agent-key-for-tests";
export const OTHER_AGENT_KEY = "other-agent-key-for-tests";
export const AUTH = { ownerToken: OWNER_TOKEN, agentKeys: { [AGENT_KEY]: "agent-a", [OTHER_AGENT_KEY]: "agent-b" } };

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export interface TestApi {
  app: FastifyInstance;
  service: FakeService;
  log: string[];
}

export function openApi(): TestApi {
  const service = createFakeService();
  const log: string[] = [];
  const app = createApi({ service, auth: AUTH, log: (line) => log.push(line) });
  onTestFinished(() => app.close());
  return { app, service, log };
}

export async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ host: "127.0.0.1", port: 0 });
  return (app.server.address() as AddressInfo).port;
}

export interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** Unlike fetch, this can send any Host header, and the same header more than once. */
export function rawRequest(port: number, path: string, headers: Record<string, string> | string[], method = "GET"): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: "127.0.0.1", port, path, method, headers, setHost: false, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}
