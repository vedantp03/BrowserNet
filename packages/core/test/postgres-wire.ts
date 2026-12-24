import { createServer, type Socket } from "node:net";
import { PGlite } from "@electric-sql/pglite";

const AUTHENTICATION_OK = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
const READY_AND_IDLE = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);

/**
 * Lets the real `pg` client talk to PGlite over TCP, to exercise the Postgres driver without a server.
 * PGlite has one session, so a connection holds it from its first message until it is idle outside a
 * transaction. True concurrency between connections is therefore not covered.
 */
export async function serveOverPostgresProtocol(): Promise<{ connectionString: string; cutOff: () => void; close: () => Promise<void> }> {
  const db = await PGlite.create();
  let turn = Promise.resolve();
  const sockets = new Set<Socket>();

  const serve = async (socket: Socket): Promise<void> => {
    let buffered = Buffer.alloc(0);
    let started = false;
    let release: (() => void) | null = null;
    try {
      for await (const chunk of socket) {
        buffered = Buffer.concat([buffered, chunk as Buffer]);
        for (;;) {
          const header = started ? 1 : 0;
          if (buffered.length < header + 4) break;
          const length = header + buffered.readUInt32BE(header);
          if (buffered.length < length) break;
          const message = buffered.subarray(0, length);
          buffered = buffered.subarray(length);
          if (!started) {
            started = true;
            socket.write(Buffer.concat([AUTHENTICATION_OK, READY_AND_IDLE]));
            continue;
          }
          if (message[0] === 0x58) return;
          if (release === null) {
            const previous = turn;
            turn = new Promise((resolve) => (release = resolve));
            await previous;
          }
          const reply = Buffer.from(await db.execProtocolRaw(new Uint8Array(message)));
          socket.write(reply);
          if (reply.subarray(-6).equals(READY_AND_IDLE)) {
            (release as (() => void) | null)?.();
            release = null;
          }
        }
      }
    } finally {
      (release as (() => void) | null)?.();
      socket.end();
      sockets.delete(socket);
    }
  };

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    serve(socket).catch(() => socket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    connectionString: `postgres://postgres@127.0.0.1:${address.port}/postgres`,
    /** Ends every connection without a word, like a server that is restarted. */
    cutOff: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      await db.close();
    },
  };
}
