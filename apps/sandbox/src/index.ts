import formbody from "@fastify/formbody";
import { MerchantSchema, type LedgerEntry, type Merchant } from "@browsernet/contracts";
import type { FastifyInstance } from "fastify";
import { Background } from "./background.ts";
import { registerPayment } from "./payment.ts";
import { messagePage } from "./pages.ts";
import { createServer, type Origins } from "./server.ts";
import { CURRENCY, Shop } from "./shop.ts";
import { protocolError, registerUcp } from "./ucp.ts";
import { registerWeb, sendPage } from "./web.ts";

export interface SandboxOptions {
  port?: number;
  paymentPort?: number;
  roguePort?: number;
  /** Multiplies every scenario delay. */
  timeScale?: number;
}

export interface Sandbox {
  merchant: Merchant;
  origin: string;
  paymentOrigin: string;
  rogueOrigin: string;
  ledger(): LedgerEntry[];
  close(): Promise<void>;
}

/** Fixed texts, because a parser's own message can quote the body, and the body can hold a card. */
function handleErrors(app: FastifyInstance, wantsJson: (path: string) => boolean): void {
  app.setErrorHandler((error, request, reply) => {
    const status = error instanceof Error && "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : 500;
    const known = status >= 400 && status < 500;
    const content = known ? "The request could not be read." : "The sandbox failed.";
    if (!wantsJson(request.url)) return sendPage(reply, messagePage("Something went wrong", content), known ? status : 500);
    const answer = protocolError(known ? status : 500, known ? "invalid_request" : "internal_error", content);
    return reply.code(answer.status).send(answer.body);
  });
  app.setNotFoundHandler((request, reply) => {
    if (!wantsJson(request.url)) return sendPage(reply, messagePage("Page not found", "We could not find what you were looking for."), 404);
    return reply.code(404).send(protocolError(404, "not_found", "There is nothing here.").body);
  });
}

export async function startSandbox(options: SandboxOptions = {}): Promise<Sandbox> {
  const { port = 4300, paymentPort = 4301, roguePort = 4302, timeScale = 1 } = options;
  if (!Number.isFinite(timeScale) || timeScale < 0) throw new RangeError("timeScale must be zero or more");

  const background = new Background(timeScale);
  const shop = new Shop(background);
  const origins: Origins = { shop: "", payment: "", rogue: "" };

  const shopServer = createServer();
  const paymentServer = createServer();
  const rogueServer = createServer();
  const servers = [shopServer, paymentServer, rogueServer];

  await shopServer.app.register(formbody);
  registerWeb(shopServer.app, shop, background, origins);
  const ucp = registerUcp(shopServer.app, shop, background, origins);
  shopServer.app.get("/__sandbox/ledger", async () => shop.ledger());
  shopServer.app.post("/__sandbox/reset", async (_request, reply) => {
    shop.reset();
    ucp.reset();
    return reply.code(204).send();
  });
  handleErrors(shopServer.app, (path) => /^\/(?:ucp|\.well-known|__sandbox)\b/.test(path));
  for (const server of [paymentServer, rogueServer]) {
    registerPayment(server.app, shop, origins);
    handleErrors(server.app, () => true);
  }

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    background.close();
    closing ??= Promise.all(servers.map((server) => server.close())).then(() => undefined);
    return closing;
  };

  try {
    origins.shop = await shopServer.listen(port);
    origins.payment = await paymentServer.listen(paymentPort);
    origins.rogue = await rogueServer.listen(roguePort);
  } catch (error) {
    await close();
    throw error;
  }

  return {
    merchant: MerchantSchema.parse({
      id: "sandbox-store",
      name: "Sandbox Store",
      origin: origins.shop,
      // The inline card form posts to the shop itself, so the shop's origin receives cards too.
      paymentOrigins: [origins.payment, origins.shop],
      routes: ["ucp", "browser"],
      browserProfile: "sandbox-store",
      currency: CURRENCY,
      mode: "test",
      payer: "browsernet",
    }),
    origin: origins.shop,
    paymentOrigin: origins.payment,
    rogueOrigin: origins.rogue,
    ledger: () => shop.ledger(),
    close,
  };
}
