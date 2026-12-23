import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createMcpServer } from "./server.ts";

// stdout carries the protocol. Everything for people goes to stderr.
const say = (line: string) => process.stderr.write(`[browsernet-mcp] ${line}\n`);

const EnvironmentSchema = z.object({
  BROWSERNET_API_URL: z.string().min(1),
  BROWSERNET_AGENT_KEY: z.string().min(1),
});

const environment = EnvironmentSchema.safeParse(process.env);
if (!environment.success) {
  say("Set BROWSERNET_API_URL, normally http://127.0.0.1:4100, and BROWSERNET_AGENT_KEY, which is agentKey in .data/credentials.json once the API has run.");
  process.exit(1);
}

try {
  const server = createMcpServer({
    apiUrl: environment.data.BROWSERNET_API_URL,
    agentKey: environment.data.BROWSERNET_AGENT_KEY,
  });
  await server.connect(new StdioServerTransport());

  const stop = () => void server.close().finally(() => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  // The client is gone once it closes stdin, and a long poll must not keep this process alive for it.
  process.stdin.once("end", stop);
  say("ready");
} catch (error) {
  say(error instanceof Error ? error.message : "could not start");
  process.exit(1);
}
