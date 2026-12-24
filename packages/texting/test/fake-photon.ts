import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

export const PROJECT = "pho_prj_test";
export const PHOTON_KEY = "photon-test-key";
export const OWNER_NUMBER = "+14155550100";
const SPACE = "pho_spc_1";
const AGENT = "pho_usr_agent";
/** The number that the owner texts. */
export const LINE_NUMBER = "+14155550199";
const PERMISSIONS = ["project:read", "project:write", "platforms:read", "platforms:write"];

interface Seat {
  id: string;
  handle: string;
  assignedPhoneNumber: string;
}

export interface Sent {
  key: string | undefined;
  spaceId: string;
  senderId: string;
  content: { type: string; text?: string };
}

/** One text frame, as a server sends it. */
function frame(text: string): Buffer {
  const body = Buffer.from(text);
  const head = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([head, body]);
}

/** Says goodbye, as both ends have to before either hangs up. */
const GOODBYE = Buffer.from([0x88, 0]);

/** Takes the complete text frames out of what a client has sent, and whether it wants to end the connection. */
function readFrames(data: Buffer): { texts: string[]; isClosing: boolean; rest: Buffer } {
  const texts: string[] = [];
  let isClosing = false;
  let rest = data;
  while (rest.length >= 6) {
    const short = (rest[1] ?? 0) & 0x7f;
    const start = short === 126 ? 4 : 2;
    const length = short === 126 ? rest.readUInt16BE(2) : short;
    if (rest.length < start + 4 + length) break;
    const mask = rest.subarray(start, start + 4);
    const body = Buffer.from(rest.subarray(start + 4, start + 4 + length).map((byte, index) => byte ^ (mask[index % 4] ?? 0)));
    const kind = (rest[0] ?? 0) & 0x0f;
    if (kind === 1) texts.push(body.toString("utf8"));
    if (kind === 8) isClosing = true;
    rest = rest.subarray(start + 4 + length);
  }
  return { texts, isClosing, rest };
}

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
}

/** Stands in for Photon: its message address, and its live events over the same protocol. */
export async function startFakePhoton() {
  const sockets = new Set<Duplex>();
  const listeners = new Map<Duplex, number>();
  const events: { seq: number; event: unknown }[] = [];
  const byKey = new Map<string, unknown>();
  let made = 0;
  const user = (id: string, handle: string) => ({ id, handle, kind: "person", platform: "imessage", projectId: PROJECT, metadata: {}, details: {} });
  /** Everybody has a conversation of their own with the line. */
  const spaceOf = (handle: string): string => (handle === OWNER_NUMBER ? SPACE : `pho_spc_${handle}`);
  const space = (kind: string, id = SPACE) => ({ id, kind, platform: "imessage", projectId: PROJECT, metadata: {}, details: {}, participantIds: [] });
  const photon = {
    /** Photon's own clock. */
    now: Date.parse("2026-03-04T10:00:00.000Z"),
    key: PHOTON_KEY,
    /** Does not answer when the other end wants to hang up, like a server behind a connection that is gone. */
    isDeaf: false,
    /** Every text that reached the phone. */
    texts: [] as string[],
    /** The same texts, by whose phone they reached. */
    inbox: new Map<string, string[]>(),
    textsTo: (handle: string): string[] => photon.inbox.get(spaceOf(handle)) ?? [],
    /** Every request to send, repeated ones too. */
    requests: [] as Sent[],
    subscriptions: [] as number[],
    /** The first event that is still kept. Nobody can go on from a place before it. */
    keptFrom: 0,
    /** What the next requests to send get instead of an answer. "lost" sends the text and then breaks the connection. */
    failures: [] as (({ status: number; code: string } & { onlyFor?: RegExp }) | "lost")[],
    url: "",
    /** What the key may do. */
    permissions: new Set(PERMISSIONS),
    /** The numbers that have a place in the project. */
    seats: [] as Seat[],
    /** What a request has to wait for before it is dealt with. */
    waitFor: (async () => undefined) as (method: string, path: string, body: string) => Promise<void>,
    /** Why nobody else gets a place, if so. */
    full: null as { status: number; code: string } | null,
    /** Gives somebody a place, as the dashboard does. */
    addSeat(handle: string): Seat {
      const seat = { id: `pho_asg_${(made += 1)}`, handle, assignedPhoneNumber: LINE_NUMBER };
      photon.seats.push(seat);
      return seat;
    },
    /** The owner writes a text. Gives its ID. */
    receive(text: string, changes: { from?: string; content?: unknown; id?: string; at?: number; kind?: string; transport?: string | null; withoutReceiver?: boolean } = {}): string {
      const id = changes.id ?? `pho_msg_in_${events.length + 1}`;
      const at = new Date(changes.at ?? (photon.now += 10_000)).toISOString();
      photon.push("message.received", {
        id,
        platform: "imessage",
        projectId: PROJECT,
        status: "received",
        content: changes.content ?? { type: "text", format: "plain", text },
        createdAt: at,
        updatedAt: at,
        deletedAt: null,
        metadata: changes.transport === null ? {} : { transport: changes.transport ?? "imessage" },
        sentBy: user("pho_usr_owner", changes.from ?? OWNER_NUMBER),
        ...(!changes.withoutReceiver && { receivedBy: user(AGENT, LINE_NUMBER) }),
        space: space(changes.kind ?? "direct", spaceOf(changes.from ?? OWNER_NUMBER)),
        timestamps: { receivedAt: at },
      });
      return id;
    },
    push(type: string, object: unknown): void {
      const seq = (events.at(-1)?.seq ?? 40) + 2;
      const event = { id: `evt_${seq}`, type, apiVersion: "2026-07-01", source: "imessage.photon", timestamp: new Date(photon.now).toISOString(), data: { object, projectId: PROJECT } };
      events.push({ seq, event });
      for (const socket of listeners.keys()) deliver(socket);
    },
    /** Apple did not take the last text that was sent. */
    failLast(): void {
      const at = new Date(photon.now).toISOString();
      photon.push("message.failed", {
        id: `pho_msg_out_${photon.texts.length}`,
        platform: "imessage",
        projectId: PROJECT,
        status: "failed",
        content: { type: "text", format: "plain", text: photon.texts.at(-1) },
        createdAt: at,
        updatedAt: at,
        deletedAt: null,
        metadata: {},
        sentBy: user(AGENT, LINE_NUMBER),
        space: space("direct", photon.requests.findLast(({ content }) => content.type === "text")?.spaceId),
        failure: { code: "RECIPIENT_UNREACHABLE", status: 422, title: "Recipient Unreachable", type: "https://photon.codes/docs/problems/recipient-unreachable" },
        timestamps: { dispatchedAt: at, failedAt: at },
      });
    },
    cutOff(): void {
      for (const socket of sockets) socket.destroy();
    },
    async close(): Promise<void> {
      photon.cutOff();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  function deliver(socket: Duplex): void {
    for (const { seq, event } of events) {
      if (seq <= (listeners.get(socket) ?? 0)) continue;
      listeners.set(socket, seq);
      socket.write(frame(`42${JSON.stringify(["delivery", event, { seq, replyExpected: false }])}`));
    }
  }

  const isAllowed = (request: IncomingMessage): boolean => request.headers.authorization === `Bearer ${photon.key}`;

  const server = createServer(async (request, response) => {
    const body = await readBody(request);
    await photon.waitFor(request.method ?? "", request.url ?? "", body);
    const answer = (status: number, value: unknown): void => void response.writeHead(status, { "content-type": status < 400 ? "application/json" : "application/problem+json" }).end(JSON.stringify(value));
    const refuse = (status: number, code: string): void => answer(status, { status, code, title: code, type: "about:blank", detail: "private detail" });
    if (!isAllowed(request)) return refuse(401, "NOT_AUTHENTICATED");
    const lacks = (permission: string): boolean => !photon.permissions.has(permission);
    const { pathname, searchParams } = new URL(request.url ?? "/", "http://photon.test");
    const seats = `/v1/projects/${PROJECT}/platforms/imessage/assignments`;
    const seatAnswer = (seat: Seat) => ({ ...seat, platform: "imessage", projectId: PROJECT, optIn: { state: "pending" }, createdAt: new Date(photon.now).toISOString(), updatedAt: new Date(photon.now).toISOString() });
    if (pathname.startsWith(seats)) {
      if (lacks(request.method === "GET" ? "platforms:read" : "platforms:write")) return refuse(403, "INSUFFICIENT_SCOPE");
      if (request.method === "GET") {
        const from = Number(searchParams.get("pageToken") ?? 0);
        // Pages hold fewer than was asked for, as the real ones may.
        const next = from + 2;
        return answer(200, { assignments: photon.seats.slice(from, next).map(seatAnswer), ...(next < photon.seats.length && { nextPageToken: String(next) }) });
      }
      if (request.method === "DELETE") {
        const found = photon.seats.find(({ id }) => pathname === `${seats}/${id}`);
        if (found === undefined) return refuse(404, "ASSIGNMENT_NOT_FOUND");
        photon.seats = photon.seats.filter((seat) => seat !== found);
        return answer(200, { ...seatAnswer(found), releasedAt: new Date(photon.now).toISOString() });
      }
      const { handle } = JSON.parse(body) as { handle: string };
      if (photon.seats.some((seat) => seat.handle === handle)) return refuse(409, "ASSIGNMENT_EXISTS");
      if (photon.full !== null) return refuse(photon.full.status, photon.full.code);
      return answer(201, seatAnswer(photon.addSeat(handle)));
    }
    if (lacks(request.method === "GET" ? "project:read" : "project:write")) return refuse(403, "INSUFFICIENT_SCOPE");
    if (request.url === `/v1/projects/${PROJECT}`) return answer(200, { id: PROJECT, name: "Test" });
    if (request.url !== `/v1/projects/${PROJECT}/messages` || request.method !== "POST") return refuse(404, "PROJECT_NOT_FOUND");
    const sent = JSON.parse(body) as Omit<Sent, "key">;
    const header = request.headers["idempotency-key"];
    const key = typeof header === "string" ? header : undefined;
    photon.requests.push({ ...sent, key });
    const [failure] = photon.failures;
    const applies = sent.content.type === "text" && failure !== undefined && (failure === "lost" || (failure.onlyFor ?? /^/).test(sent.content.text ?? ""));
    if (applies) photon.failures.shift();
    if (applies && failure !== "lost") return refuse(failure.status, failure.code);
    let message = key === undefined ? undefined : byKey.get(key);
    if (message === undefined) {
      if (sent.content.type === "text") {
        photon.texts.push(sent.content.text ?? "");
        photon.inbox.set(sent.spaceId, [...(photon.inbox.get(sent.spaceId) ?? []), sent.content.text ?? ""]);
      }
      const at = new Date(photon.now).toISOString();
      message = { id: `pho_msg_out_${photon.texts.length}`, platform: "imessage", projectId: PROJECT, status: "dispatched", content: sent.content, createdAt: at, updatedAt: at, deletedAt: null, metadata: {}, timestamps: { dispatchedAt: at } };
      if (key !== undefined) byKey.set(key, message);
    }
    if (applies) return void response.destroy();
    answer(202, message);
  });

  server.on("upgrade", (request, socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      listeners.delete(socket);
    });
    socket.on("error", () => undefined);
    if (!isAllowed(request) || !request.url?.startsWith(`/v1/projects/${PROJECT}/events/ws?`)) return void socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
    const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.write(frame(`0${JSON.stringify({ sid: "s", upgrades: [], pingInterval: 25_000, pingTimeout: 20_000, maxPayload: 1_000_000 })}`));
    let buffered: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const { texts, isClosing, rest } = readFrames(Buffer.concat([buffered, chunk]));
      buffered = rest;
      if (isClosing && !photon.isDeaf) return void socket.end(GOODBYE);
      for (const text of texts) {
        if (text === "40") socket.write(frame(`40${JSON.stringify({ sid: "n" })}`));
        const subscribe = /^421(\["subscribe",.*)$/.exec(text)?.[1];
        if (subscribe === undefined) continue;
        const [, { startSeq, apiVersion }] = JSON.parse(subscribe) as [string, { startSeq: number; apiVersion: string }];
        photon.subscriptions.push(startSeq);
        if (startSeq !== 0 && startSeq < photon.keptFrom) {
          socket.write(frame(`431${JSON.stringify([{ ok: false, error: { code: "protocol_violation", message: "startSeq is not kept any more", fatal: true, retryable: false } }])}`));
          continue;
        }
        const from = startSeq === 0 ? (events.at(-1)?.seq ?? 40) : startSeq;
        socket.write(frame(`431${JSON.stringify([{ ok: true, apiVersion, startSeq: from, connectionId: "c" }])}`));
        listeners.set(socket, from);
        deliver(socket);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // listen() resolved on a TCP port, so the address is never a pipe name or null.
  photon.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return photon;
}

export type FakePhoton = Awaited<ReturnType<typeof startFakePhoton>>;
