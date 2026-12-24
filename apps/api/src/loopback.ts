import { connect, createServer, type Socket } from "node:net";
import { pipeline } from "node:stream";

/** Any free port has to be free at both addresses, which takes more than one try now and then. */
const TRIES_FOR_ANY_PORT = 20;

const codeOf = (error: unknown): string | null => (error instanceof Error && "code" in error ? String(error.code) : null);

interface Held {
  port: number;
  /** Lets connections through to 127.0.0.1. Until then they wait. */
  open(): void;
  close(): Promise<void>;
}

/** Null when this computer has no IPv6. Then nothing else can answer there either. */
async function holdIpv6(port: number): Promise<Held | null> {
  const sockets = new Set<Socket>();
  const waiting = new Set<() => void>();
  let isOpen = false;
  let heldPort = port;

  const keep = (socket: Socket): Socket => {
    sockets.add(socket);
    return socket.once("close", () => sockets.delete(socket)).setNoDelay(true);
  };
  const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (incoming) => {
    keep(incoming);
    const pass = (): void => {
      const outgoing = keep(connect({ port: heldPort, host: "127.0.0.1", allowHalfOpen: true }));
      // Each end learns from its own side that the other is gone, so there is nothing to report.
      pipeline(incoming, outgoing, () => undefined);
      pipeline(outgoing, incoming, () => undefined);
    };
    incoming.on("error", () => undefined);
    if (isOpen) return pass();
    waiting.add(pass);
    incoming.once("close", () => waiting.delete(pass));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ port, host: "::1", exclusive: true }, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    if (codeOf(error) === "EADDRNOTAVAIL" || codeOf(error) === "EAFNOSUPPORT") return null;
    throw error;
  }
  const address = server.address();
  if (address !== null && typeof address === "object") heldPort = address.port;
  return {
    port: heldPort,
    open() {
      isOpen = true;
      for (const pass of waiting) pass();
      waiting.clear();
    },
    async close() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

const taken = (port: number, cause: unknown): Error => new Error(`Another program already uses port ${port}. Maybe BrowserNet is running already.`, { cause });

/** Fails like the server that is to come would, but before anything else is touched. */
export async function requireFree(port: number): Promise<void> {
  if (port === 0) return;
  const probe = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen({ port, host: "127.0.0.1", exclusive: true }, resolve);
    });
  } catch (error) {
    throw codeOf(error) === "EADDRINUSE" ? taken(port, error) : error;
  }
  await new Promise<void>((resolve) => probe.close(() => resolve()));
}

/**
 * Runs a server that `listen` opens on 127.0.0.1 so that it is all of localhost. Programs look that name up
 * and often try [::1] first. Another program that listens there would be sent the owner's token and
 * password, so BrowserNet holds that address too and passes on what arrives, once its own server answers.
 */
export async function listenOnLocalhost<T>(port: number, listen: (port: number) => Promise<T>): Promise<{ opened: T; close(): Promise<void> }> {
  for (let tries = port === 0 ? TRIES_FOR_ANY_PORT : 1; ; tries -= 1) {
    let held: Held | null = null;
    try {
      held = await holdIpv6(port);
      const opened = await listen(held?.port ?? port);
      held?.open();
      return { opened, close: async () => held?.close() };
    } catch (error) {
      await held?.close();
      if (codeOf(error) !== "EADDRINUSE") throw error;
      if (tries <= 1) throw taken(port, error);
    }
  }
}
