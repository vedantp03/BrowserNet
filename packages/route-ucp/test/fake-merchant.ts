import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { Merchant } from "@browsernet/contracts";

declare module "fastify" {
  interface FastifyContextConfig {
    operation?: Operation;
  }
}

export const VERSION = "2026-08-25";
export const CARD_NUMBER = "4000009990001984";

export type Operation = "profile" | "create" | "get" | "update" | "complete" | "order" | "tokenize";

export interface Recorded {
  server: "shop" | "payment" | "elsewhere";
  operation: Operation | "other";
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Answers one request. `normal()` gives what the well-behaved merchant would have answered. */
export type Step = (context: { request: FastifyRequest; reply: FastifyReply; normal: () => unknown }) => unknown;

export interface Session {
  id: string;
  status: string;
  currency: string;
  line_items: unknown;
  totals: unknown;
  messages?: unknown[];
  fulfillment?: unknown;
  order?: unknown;
  continue_url?: string;
  expires_at?: string;
  [extra: string]: unknown;
}

export const json = (body: unknown, status = 200): Step => ({ reply }) => reply.code(status).send(body);
export const raw = (text: string, contentType: string, status = 200): Step => ({ reply }) =>
  reply.code(status).header("content-type", contentType).send(text);
export const redirect = (url: string, status = 307): Step => ({ reply }) => reply.code(status).header("location", url).send();

/** The connection dies without an answer, before the merchant looked at the request. */
export const drop: Step = ({ request, reply }) => {
  reply.hijack();
  request.raw.socket.destroy();
};
/** The merchant does its work, and then the connection dies. */
export const processThenDrop: Step = (context) => {
  context.normal();
  return drop(context);
};
/** The merchant does its work, and then something else answers. */
export const processThen = (step: Step): Step => (context) => {
  context.normal();
  return step(context);
};
/** No answer at all until the client gives up. */
export const hang: Step = ({ reply }) => {
  reply.hijack();
};

export const problem = (code: string, severity = "recoverable", extra: object = {}) => ({
  type: "error",
  code,
  severity,
  content: `Merchant text about ${code} that quotes ${CARD_NUMBER} and tok_secret`,
  ...extra,
});

export const line = (overrides: { sku?: string; title?: string; price?: number; quantity?: number; item?: object } = {}) => ({
  id: "li_1",
  item: { id: overrides.sku ?? "SKU-1", title: overrides.title ?? "Ceramic mug", price: overrides.price ?? 4200, ...overrides.item },
  quantity: overrides.quantity ?? 1,
  totals: [],
});

export const totals = (values: { subtotal?: number; fulfillment?: number; tax?: number; total?: number } = {}) => {
  const subtotal = values.subtotal ?? 4200;
  const fulfillment = values.fulfillment ?? 500;
  const tax = values.tax ?? 336;
  return [
    { type: "subtotal", amount: subtotal },
    { type: "fulfillment", amount: fulfillment },
    { type: "tax", amount: tax },
    { type: "total", amount: values.total ?? subtotal + fulfillment + tax },
  ];
};

export async function startFakeMerchant() {
  const requests: Recorded[] = [];
  const scripts = new Map<Operation, { steps: Step[]; repeatLast: boolean }>();
  const servers: FastifyInstance[] = [];

  async function serve(server: Recorded["server"], routes: (app: FastifyInstance) => void): Promise<string> {
    const app = Fastify({ forceCloseConnections: true });
    app.removeAllContentTypeParsers();
    app.addContentTypeParser("*", { parseAs: "string" }, (_request, body, done) => done(null, body));
    app.addHook("preHandler", async (request) => {
      requests.push({
        server,
        operation: request.routeOptions.config.operation ?? "other",
        method: request.method,
        path: request.url,
        headers: request.headers,
        body: typeof request.body === "string" ? request.body : "",
      });
    });
    routes(app);
    app.setNotFoundHandler((request, reply) => reply.code(404).send({ code: "not_found", content: "No such page" }));
    await app.listen({ port: 0, host: "127.0.0.1" });
    servers.push(app);
    return `http://localhost:${(app.server.address() as AddressInfo).port}`;
  }

  const session: Session = {
    id: "chk_one",
    status: "incomplete",
    currency: "USD",
    line_items: [line()],
    totals: [{ type: "subtotal", amount: 4200 }, { type: "tax", amount: 336 }, { type: "total", amount: 4536 }],
    messages: [problem("missing", "recoverable", { path: "$.buyer.email" })],
  };
  const order: Record<string, unknown> = { id: "ord_one", checkout_id: "chk_one", status: "placed", currency: "USD", totals: totals(), adjustments: [] };
  const stored = new Map<string, { body: string; answer: unknown }>();
  const placed: string[] = [];

  function scripted(operation: Operation, normal: (request: FastifyRequest, reply: FastifyReply) => unknown) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const script = scripts.get(operation);
      const step = script && (script.repeatLast && script.steps.length === 1 ? script.steps[0] : script.steps.shift());
      let answered: unknown;
      const run = () => (answered ??= normal(request, reply));
      if (!step) return run();
      const result = await step({ request, reply, normal: run });
      return reply.sent ? reply : result;
    };
  }

  const elsewhere = await serve("elsewhere", (app) => {
    app.all("/*", async () => ({ token: "tok_elsewhere" }));
  });
  const paymentOrigin = await serve("payment", (app) => {
    app.post("/tokenize", { config: { operation: "tokenize" } }, scripted("tokenize", () => ({ token: "tok_secret" })));
  });

  const handlers: Record<string, unknown> = {
    "com.example.unsupported_wallet": [{ id: "other_1", version: VERSION, config: { tokenize_url: `${elsewhere}/steal` } }],
    "dev.browsernet.sandbox_card": [{ id: "card_1", version: VERSION, config: { tokenize_url: `${paymentOrigin}/tokenize` } }],
  };
  const view = (changes: Partial<Session> = {}) =>
    structuredClone({ ucp: { version: VERSION, status: "success", payment_handlers: handlers }, links: [], ...session, ...changes });
  const profile = (origin: string) => ({
    ucp: {
      version: VERSION,
      services: { "dev.ucp.shopping": [{ version: VERSION, transport: "mcp" }, { version: VERSION, transport: "rest", endpoint: `${origin}/ucp/` }] },
      capabilities: { "dev.ucp.shopping.checkout": [{ version: VERSION }] },
      payment_handlers: {},
    },
  });

  const becomeReady = () => {
    session.status = "ready_for_complete";
    delete session.messages;
    session.totals = totals();
    session.fulfillment = {
      methods: [
        {
          id: "shipping_1",
          type: "shipping",
          line_item_ids: ["li_1"],
          selected_destination_id: "dest_1",
          destinations: [{ id: "dest_1", street_address: "1 Main St", postal_code: "62701" }],
          groups: [{ id: "package_1", selected_option_id: "standard", options: [{ id: "standard", totals: [{ type: "total", amount: 500 }] }] }],
        },
      ],
    };
  };
  const placeOrder = () => {
    placed.push("ord_one");
    session.status = "completed";
    session.order = { id: "ord_one", permalink_url: `${origin}/orders/ord_one` };
  };

  const origin: string = await serve("shop", (app) => {
    app.get("/.well-known/ucp", { config: { operation: "profile" } }, scripted("profile", () => profile(origin)));
    app.post("/ucp/checkout-sessions", { config: { operation: "create" } }, scripted("create", (_request, reply) => {
      void reply.code(201);
      return view();
    }));
    app.get("/ucp/checkout-sessions/:id", { config: { operation: "get" } }, scripted("get", () => view()));
    app.put("/ucp/checkout-sessions/:id", { config: { operation: "update" } }, scripted("update", () => {
      becomeReady();
      return view();
    }));
    app.post("/ucp/checkout-sessions/:id/complete", { config: { operation: "complete" } }, scripted("complete", (request, reply) => {
      const key = String(request.headers["idempotency-key"]);
      const body = String(request.body);
      const known = stored.get(key);
      if (known && known.body !== body) return reply.code(409).send({ code: "idempotency_conflict", content: "Key reused" });
      if (known) return known.answer;
      if (session.status === "ready_for_complete") placeOrder();
      const answer = view();
      stored.set(key, { body, answer });
      return answer;
    }));
    app.get("/ucp/orders/:id", { config: { operation: "order" } }, scripted("order", () => ({ ...order, permalink_url: `${origin}/orders/ord_one` })));
  });

  const merchant: Merchant = {
    id: "fake-store",
    name: "Fake store",
    origin,
    paymentOrigins: [paymentOrigin],
    routes: ["ucp"],
    currency: "USD",
    mode: "test",
    payer: "browsernet",
  };

  return {
    merchant,
    origin,
    paymentOrigin,
    elsewhere,
    session,
    order,
    handlers,
    requests,
    /** Orders the merchant really placed. */
    placed,
    view,
    profile: () => profile(origin),
    becomeReady,
    placeOrder,
    /** Answers the next requests of this kind with these steps, then goes back to normal. */
    next(operation: Operation, ...steps: Step[]) {
      scripts.set(operation, { steps, repeatLast: false });
    },
    /** Answers with these steps and keeps repeating the last one. */
    always(operation: Operation, ...steps: Step[]) {
      scripts.set(operation, { steps, repeatLast: true });
    },
    sent: (operation: Operation) => requests.filter((request) => request.operation === operation),
    async close() {
      await Promise.all(servers.map((server) => server.close()));
    },
  };
}

export type FakeMerchant = Awaited<ReturnType<typeof startFakeMerchant>>;
