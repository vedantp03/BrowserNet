import type { Socket } from "node:net";
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";

/** Filled in once the ports are known, before anyone has been told where to connect. */
export interface Origins {
  shop: string;
  payment: string;
  rogue: string;
}

export interface Server {
  app: FastifyInstance;
  listen(port: number): Promise<string>;
  close(): Promise<void>;
}

export function userAgentOf(request: FastifyRequest): string {
  return request.headers["user-agent"] ?? "";
}

/** Destroys the socket without a single response byte. */
export function dropConnection(reply: FastifyReply): FastifyReply {
  reply.hijack();
  reply.raw.socket?.destroy();
  return reply;
}

export function createServer(): Server {
  // No logger: a request log could end up holding card numbers.
  const app = fastify({ logger: false, exposeHeadRoutes: false, bodyLimit: 64 * 1024, forceCloseConnections: true });
  const sockets = new Set<Socket>();
  app.server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  app.addHook("onSend", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
  });
  return {
    app,
    async listen(port) {
      await app.listen({ port, host: "127.0.0.1" });
      const address = app.server.address();
      if (address === null || typeof address === "string") throw new Error("The sandbox server has no port");
      return `http://localhost:${address.port}`;
    },
    async close() {
      const closed = app.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}
