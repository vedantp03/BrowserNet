import { once } from "node:events";
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

export interface FakeTools {
  /** Where the program connects. */
  url: string;
  key: string;
  /** What was called, in order. */
  calls: { tool: string; args: unknown }[];
  /** Requests that did not carry the key. */
  strangers: number;
  close(): Promise<void>;
}

/** Stands in for BrowserNet's tools. It speaks the protocol the way BrowserNet does: no sessions, no streams. */
export async function startFakeTools(key = "bn_access_test_key"): Promise<FakeTools> {
  const calls: FakeTools["calls"] = [];
  const state = { strangers: 0 };
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (body += chunk));
    request.on("end", async () => {
      if (request.headers.authorization !== `Bearer ${key}`) {
        state.strangers += 1;
        return void response.writeHead(401, { "content-type": "application/json" }).end("{}");
      }
      if (request.method !== "POST") return void response.writeHead(405, { allow: "POST" }).end();
      const tools = new McpServer({ name: "browsernet", version: "0" });
      const add = (name: string, answer: string, isReading: boolean): void => {
        tools.registerTool(name, { description: name, inputSchema: { query: z.string().optional(), purchase_id: z.string().optional() }, annotations: { readOnlyHint: isReading, openWorldHint: true, destructiveHint: false } }, (args) => {
          calls.push({ tool: name, args });
          return { content: [{ type: "text", text: answer }] };
        });
      };
      add("search_products", "One pair of wool socks for $9.99.", true);
      add("request_purchase", "Purchase pur_1 is in state awaiting_approval.", false);
      add("answer_text", "Delivered.", false);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await tools.connect(transport);
      await transport.handleRequest(request, response, JSON.parse(body));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    key,
    calls,
    get strangers() {
      return state.strangers;
    },
    async close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
