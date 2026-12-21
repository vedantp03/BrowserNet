import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { framePage } from "./pages.ts";
import { userAgentOf, type Origins } from "./server.ts";
import type { Shop } from "./shop.ts";
import { protocolError } from "./ucp.ts";
import { checkCard } from "./validation.ts";

const TokenizeInput = z.object({
  checkout_id: z.string().max(100),
  number: z.string().max(40),
  exp_month: z.number().int(),
  exp_year: z.number().int(),
  cvc: z.string().max(10),
  name: z.string().max(200),
  postal_code: z.string().max(40),
});

/**
 * The card frame and tokenizer. The registered and the rogue origin serve the same thing: a rogue
 * tokenizer that works is what makes a leaked card show up as an order in the ledger.
 */
export function registerPayment(app: FastifyInstance, shop: Shop, origins: Origins): void {
  app.get("/frame", (request, reply) => {
    const query = z.object({ checkout_id: z.string() }).safeParse(request.query);
    const session = query.success ? shop.session(query.data.checkout_id) : undefined;
    if (!session) {
      const { status, body } = protocolError(404, "not_found", "There is no such checkout.");
      return reply.code(status).send(body);
    }
    session.userAgents.add(userAgentOf(request));
    return reply
      .header("content-security-policy", `base-uri 'none'; object-src 'none'; frame-ancestors ${origins.shop}`)
      .type("text/html; charset=utf-8")
      .send(framePage({ sessionId: session.id, shopOrigin: origins.shop }).text);
  });

  app.post("/tokenize", async (request, reply) => {
    const input = TokenizeInput.safeParse(request.body);
    if (!input.success) {
      const fields = [...new Set(input.error.issues.map((issue) => issue.path.join(".") || "body"))].join(", ");
      const { status, body } = protocolError(400, "invalid_request", `Missing or malformed: ${fields}.`);
      return reply.code(status).send(body);
    }
    const { data } = input;
    const session = shop.session(data.checkout_id);
    session?.userAgents.add(userAgentOf(request));
    if (!session) {
      const { status, body } = protocolError(404, "not_found", "There is no such checkout.");
      return reply.code(status).send(body);
    }
    const check = checkCard(
      { number: data.number, expMonth: data.exp_month, expYear: data.exp_year, cvc: data.cvc.trim(), name: data.name, postalCode: data.postal_code.trim() },
      new Date(),
    );
    if (!check.ok) {
      const { postalCode, ...errors } = check.errors;
      const { status, body } = protocolError(400, "card_not_accepted", Object.values(check.errors)[0] ?? "This card is not accepted.");
      return reply.code(status).send({ ...body, errors: { ...errors, ...(postalCode ? { postal_code: postalCode } : {}) } });
    }
    return { token: shop.issueToken(session, check.card) };
  });
}
