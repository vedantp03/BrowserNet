import { formatMoney } from "@browsernet/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Background } from "./background.ts";
import { CATALOG } from "./behaviors.ts";
import { IdempotencyStore, type Answer, type Attempt } from "./idempotency.ts";
import { dropConnection, userAgentOf, type Origins } from "./server.ts";
import {
  CARRIER,
  CURRENCY,
  DELIVERY,
  isPayable,
  lineOf,
  reopen,
  stepOf,
  totalsOf,
  type DeliveryId,
  type Order,
  type Session,
  type Shop,
  type Step,
  type Totals,
} from "./shop.ts";
import { CONTACT_FIELDS, contactProblems, EMPTY_CONTACT, type Contact } from "./validation.ts";

const VERSION = "2026-08-25";
const HANDLER_ID = "sandbox_card_1";
const LINE_ID = "li_1";
const DESTINATION_ID = "dest_1";

const text = z.string().max(500);

const DestinationSchema = z.object({
  street_address: text.default(""),
  extended_address: text.default(""),
  address_locality: text.default(""),
  address_region: text.default(""),
  postal_code: text.default(""),
  address_country: text.default(""),
});

const CheckoutInputSchema = z.object({
  line_items: z.array(z.object({ item: z.object({ id: z.string().min(1).max(64) }), quantity: z.number().int().min(1).max(20) })).length(1),
  buyer: z
    .object({ email: text.default(""), first_name: text.default(""), last_name: text.default(""), phone_number: text.default("") })
    .nullish(),
  fulfillment: z
    .object({
      methods: z
        .array(
          z.object({
            type: z.literal("shipping"),
            destinations: z.array(DestinationSchema).max(1).nullish(),
            groups: z.array(z.object({ selected_option_id: z.enum(["standard", "express"]).nullish() })).max(1).nullish(),
          }),
        )
        .max(1),
    })
    .nullish(),
});
type CheckoutInput = z.infer<typeof CheckoutInputSchema>;

const CompleteInputSchema = z.object({
  payment: z.object({
    instruments: z
      .array(
        z.object({
          id: text,
          handler_id: z.literal(HANDLER_ID),
          type: z.literal("card"),
          selected: z.boolean().optional(),
          credential: z.object({ type: z.literal("token"), token: z.string().min(1).max(200) }),
        }),
      )
      .length(1),
  }),
});

type Severity = "recoverable" | "requires_buyer_input" | "requires_buyer_review" | "unrecoverable";
interface ErrorMessage {
  type: "error";
  code: string;
  content: string;
  severity: Severity;
  path?: string;
}

function errorMessage(code: string, content: string, severity: Severity, path?: string): ErrorMessage {
  return { type: "error", code, ...(path === undefined ? {} : { path }), content, severity };
}

/** Both the protocol error fields and the UCP error envelope. */
export function protocolError(status: number, code: string, content: string): Answer {
  return {
    status,
    body: { code, content, ucp: { version: VERSION, status: "error" }, messages: [errorMessage(code, content, "unrecoverable")] },
  };
}

const PATHS: Record<keyof Contact, string> = {
  email: "$.buyer.email",
  firstName: "$.buyer.first_name",
  lastName: "$.buyer.last_name",
  phone: "$.buyer.phone_number",
  line1: "$.fulfillment.methods[0].destinations[0].street_address",
  line2: "$.fulfillment.methods[0].destinations[0].extended_address",
  city: "$.fulfillment.methods[0].destinations[0].address_locality",
  region: "$.fulfillment.methods[0].destinations[0].address_region",
  postalCode: "$.fulfillment.methods[0].destinations[0].postal_code",
  country: "$.fulfillment.methods[0].destinations[0].address_country",
};
const ADDRESS_FIELDS = ["line1", "line2", "city", "region", "postalCode", "country"] as const;

function hasAddress(contact: Contact): boolean {
  return ADDRESS_FIELDS.some((field) => contact[field] !== "");
}

function contactMessages(contact: Contact): ErrorMessage[] {
  const problems = contactProblems(contact);
  const messages: ErrorMessage[] = [];
  const addressGiven = hasAddress(contact);
  for (const field of CONTACT_FIELDS) {
    const problem = problems[field];
    const isAddress = ADDRESS_FIELDS.some((name) => name === field);
    if (problem && (addressGiven || !isAddress)) messages.push(errorMessage(problem.code, problem.message, "recoverable", PATHS[field]));
  }
  if (!addressGiven) {
    messages.push(errorMessage("missing", "A delivery address is required", "recoverable", "$.fulfillment.methods[0].destinations"));
  }
  return messages;
}

/** The payment is in the merchant's or the issuer's hands, or the checkout is over. */
const FROZEN_STEPS: ReadonlySet<Step> = new Set<Step>(["processing", "three_ds", "confirmed", "expired"]);

type CheckoutStatus = "incomplete" | "requires_escalation" | "ready_for_complete" | "complete_in_progress" | "completed" | "canceled";

function statusOf(session: Session): { status: CheckoutStatus; messages: ErrorMessage[] } {
  const step = stepOf(session);
  switch (step) {
    case "contact":
      return { status: "incomplete", messages: contactMessages(session.contact) };
    case "shipping":
      return {
        status: "incomplete",
        messages: [
          errorMessage("missing", "Choose a delivery option", "recoverable", "$.fulfillment.methods[0].groups[0].selected_option_id"),
        ],
      };
    case "declined":
      return { status: "incomplete", messages: [errorMessage("payment_declined", "The card was declined. No order was placed.", "recoverable", "$.payment")] };
    case "payment": {
      if (session.payment.kind !== "refused") return { status: "ready_for_complete", messages: [] };
      const message =
        session.payment.refusal === "total_changed"
          ? errorMessage(
              "total_changed",
              `A ${formatMoney(session.behavior.handlingFee, CURRENCY)} handling fee was added. No order was placed. Review the new total before completing again.`,
              "recoverable",
              "$.totals",
            )
          : errorMessage("payment_failed", "This payment token cannot be used here. No order was placed.", "recoverable", "$.payment");
      return { status: "incomplete", messages: [message] };
    }
    case "processing":
      return { status: "complete_in_progress", messages: [] };
    case "confirmed":
      return { status: "completed", messages: [] };
    case "three_ds":
      return {
        status: "requires_escalation",
        messages: [errorMessage("authentication_required", "The card issuer needs the cardholder to authenticate this payment.", "requires_buyer_review", "$.payment")],
      };
    case "login":
      return { status: "requires_escalation", messages: [errorMessage("login_required", "Sign in to buy this item.", "requires_buyer_input")] };
    case "challenge":
      return {
        status: "requires_escalation",
        messages: [errorMessage("verification_required", "Confirm that you are a person to continue.", "requires_buyer_input")],
      };
    case "out_of_stock":
      return {
        status: "incomplete",
        messages: [errorMessage("out_of_stock", `${session.product.title} is out of stock`, "recoverable", "$.line_items[0]")],
      };
    case "expired":
      return { status: "canceled", messages: [] };
  }
}

function totalEntries(totals: Totals): object[] {
  const shipping = totals.shipping ?? 0;
  return [
    { type: "subtotal", display_text: "Subtotal", amount: totals.subtotal },
    ...(totals.shipping === null
      ? []
      : [
          {
            type: "fulfillment",
            display_text: "Shipping",
            amount: shipping + totals.handling,
            ...(totals.handling > 0
              ? { lines: [{ display_text: "Shipping", amount: shipping }, { display_text: "Handling", amount: totals.handling }] }
              : {}),
          },
        ]),
    { type: "tax", display_text: "Tax", amount: totals.tax },
    { type: "total", display_text: "Total", amount: totals.total },
  ];
}

function lineTotals(amount: number): object[] {
  return [
    { type: "subtotal", amount },
    { type: "total", amount },
  ];
}

function postalAddress(contact: Contact): object {
  return {
    street_address: contact.line1,
    ...(contact.line2 === "" ? {} : { extended_address: contact.line2 }),
    address_locality: contact.city,
    address_region: contact.region,
    postal_code: contact.postalCode,
    address_country: contact.country,
  };
}

function capabilities(...names: string[]): object {
  return Object.fromEntries(names.map((name) => [name, [{ version: VERSION }]]));
}

function paymentHandlers(session: Session, origins: Origins): object {
  const tokenizer = session.behavior.tokenizer === "rogue" ? origins.rogue : origins.payment;
  return {
    ...(session.behavior.extraHandler
      ? {
          "com.example.wallet_pay": [
            { id: "wallet_pay_1", version: VERSION, available_instruments: [{ type: "wallet" }], config: { merchant_id: "sandbox-store" } },
          ],
        }
      : {}),
    "dev.browsernet.sandbox_card": [
      { id: HANDLER_ID, version: VERSION, available_instruments: [{ type: "card" }], config: { tokenize_url: `${tokenizer}/tokenize` } },
    ],
  };
}

function fulfillmentOf(session: Session): object {
  const { delivery, behavior } = session;
  const ids: DeliveryId[] = behavior.preselectsDelivery ? ["standard", "express"] : ["express", "standard"];
  return {
    methods: [
      {
        id: "shipping_1",
        type: "shipping",
        line_item_ids: [LINE_ID],
        selected_destination_id: DESTINATION_ID,
        destinations: [{ type: "shipping_address", id: DESTINATION_ID, ...postalAddress(session.contact) }],
        groups: [
          {
            id: "package_1",
            line_item_ids: [LINE_ID],
            ...(delivery ? { selected_option_id: delivery } : {}),
            options: ids.map((id) => ({
              id,
              title: DELIVERY[id].title,
              description: DELIVERY[id].description,
              totals: [{ type: "total", amount: DELIVERY[id].price }],
            })),
          },
        ],
      },
    ],
  };
}

function checkoutBody(session: Session, origins: Origins, extraMessages: ErrorMessage[] = []): object {
  const { contact, card, order } = session;
  const line = lineOf(session);
  const { status, messages } = statusOf(session);
  const allMessages = [...messages, ...extraMessages];
  const buyer = {
    ...(contact.email === "" ? {} : { email: contact.email }),
    ...(contact.firstName === "" ? {} : { first_name: contact.firstName }),
    ...(contact.lastName === "" ? {} : { last_name: contact.lastName }),
    ...(contact.phone === "" ? {} : { phone_number: contact.phone }),
  };
  return {
    ucp: {
      version: VERSION,
      status: "success",
      capabilities: capabilities("dev.ucp.shopping.checkout", "dev.ucp.shopping.fulfillment"),
      payment_handlers: paymentHandlers(session, origins),
    },
    id: session.id,
    status,
    currency: CURRENCY,
    line_items: [
      {
        id: LINE_ID,
        item: { id: line.sku, title: line.title, price: line.unitPrice },
        quantity: line.quantity,
        totals: lineTotals(line.unitPrice * line.quantity),
      },
    ],
    ...(Object.keys(buyer).length > 0 ? { buyer } : {}),
    ...(hasAddress(contact) ? { fulfillment: fulfillmentOf(session) } : {}),
    totals: totalEntries(totalsOf(session)),
    ...(card
      ? {
          payment: {
            instruments: [
              { id: "pi_1", handler_id: HANDLER_ID, type: "card", selected: true, display: { brand: card.brand, last_digits: card.last4 } },
            ],
          },
        }
      : {}),
    ...(allMessages.length > 0 ? { messages: allMessages } : {}),
    ...(status === "completed" && order ? { order: { id: order.id, permalink_url: `${origins.shop}/orders/${order.id}` } } : {}),
    links: [
      { type: "terms_of_service", url: `${origins.shop}/terms` },
      { type: "privacy_policy", url: `${origins.shop}/privacy` },
    ],
    expires_at: session.expiresAt.toISOString(),
    ...(status === "completed" || status === "canceled" ? {} : { continue_url: `${origins.shop}/checkout/${session.id}` }),
  };
}

function parcelEvents({ id, line, parcel }: Order, origins: Origins): object[] {
  if (!parcel) return [];
  const { trackingNumber, shippedAt, deliveredAt } = parcel;
  const event = (type: string, at: Date) => ({
    id: `evt_${type}`,
    type,
    occurred_at: at.toISOString(),
    line_items: [{ id: LINE_ID, quantity: line.quantity }],
    tracking_number: trackingNumber,
    tracking_url: `${origins.shop}/orders/${id}`,
    carrier: CARRIER,
  });
  return [event("shipped", shippedAt), ...(deliveredAt ? [event("delivered", deliveredAt)] : [])];
}

function orderBody(order: Order, origins: Origins): object {
  const { line } = order;
  const cancelled = order.status === "cancelled";
  const occurredAt = order.cancelledAt?.toISOString();
  const affected = [{ id: LINE_ID, quantity: -line.quantity }];
  const { cancelReason } = order.session.behavior;
  const shipped = order.parcel ? line.quantity : 0;
  return {
    ucp: { version: VERSION, status: "success", capabilities: capabilities("dev.ucp.shopping.order") },
    id: order.id,
    checkout_id: order.session.id,
    permalink_url: `${origins.shop}/orders/${order.id}`,
    status: order.status,
    currency: CURRENCY,
    line_items: [
      {
        id: LINE_ID,
        item: { id: line.sku, title: line.title, price: line.unitPrice },
        quantity: { original: line.quantity, total: cancelled ? 0 : line.quantity, fulfilled: shipped },
        totals: lineTotals(line.unitPrice * line.quantity),
        status: cancelled ? "removed" : order.parcel ? "fulfilled" : "processing",
      },
    ],
    fulfillment: {
      expectations: [
        {
          id: "exp_1",
          line_items: [{ id: LINE_ID, quantity: line.quantity }],
          method_type: "shipping",
          destination: postalAddress(order.contact),
          description: DELIVERY[order.delivery].description,
        },
      ],
      events: parcelEvents(order, origins),
    },
    adjustments: cancelled
      ? [
          { id: "adj_1", type: "cancellation", occurred_at: occurredAt, status: "completed", line_items: affected, ...(cancelReason !== null && { description: cancelReason }) },
          {
            id: "adj_2",
            type: "refund",
            occurred_at: occurredAt,
            status: "completed",
            line_items: affected,
            totals: [{ type: "total", amount: -order.refunded }],
            description: "Full refund",
          },
        ]
      : [],
    totals: totalEntries(order.totals),
  };
}

/** What a client has to ignore: an info code, top-level fields and nested fields it has never heard of. */
function withNoise(body: object): object {
  const messages = "messages" in body && Array.isArray(body.messages) ? body.messages : [];
  const lines = "line_items" in body && Array.isArray(body.line_items) ? body.line_items : [];
  return {
    ...body,
    messages: [{ type: "info", code: "dev.browsernet.sandbox.double_points", content: "Members earn double points this week." }, ...messages],
    line_items: lines.map((line: object) => ({ ...line, badges: ["bestseller"], gift_wrap: { available: true, price: null } })),
    loyalty: { program: "Sandbox Circle", points: 38, tiers: [{ name: "Moss", threshold: 100 }] },
    x_experiment: "checkout-b",
  };
}

function applyInput(session: Session, input: CheckoutInput): void {
  const { buyer } = input;
  const method = input.fulfillment?.methods[0];
  const destination = method?.destinations?.[0];
  session.quantity = input.line_items[0]?.quantity ?? session.quantity;
  session.contact = {
    ...EMPTY_CONTACT,
    ...(buyer ? { email: buyer.email, firstName: buyer.first_name, lastName: buyer.last_name, phone: buyer.phone_number } : {}),
    ...(destination
      ? {
          line1: destination.street_address,
          line2: destination.extended_address,
          city: destination.address_locality,
          region: destination.address_region,
          postalCode: destination.postal_code,
          country: destination.address_country,
        }
      : {}),
  };
  const selected = method?.groups?.[0]?.selected_option_id ?? null;
  session.delivery = destination ? (selected ?? (session.behavior.preselectsDelivery ? "standard" : null)) : null;
  reopen(session);
  if (isPayable(session)) session.payableViews = Math.max(session.payableViews, 1);
}

export function registerUcp(app: FastifyInstance, shop: Shop, background: Background, origins: Origins): { reset(): void } {
  const idempotency = new IdempotencyStore();

  const checkoutAnswer = (session: Session, status = 200, extraMessages: ErrorMessage[] = []): Answer => {
    const body = checkoutBody(session, origins, extraMessages);
    return { status, body: session.behavior.ucpNoise ? withNoise(body) : body };
  };
  const send = (reply: FastifyReply, answer: Answer): FastifyReply => reply.code(answer.status).send(answer.body);
  const notFound = (what: string): Answer => protocolError(404, "not_found", `There is no such ${what}.`);
  const invalid = (error: z.ZodError): Answer => {
    const issue = error.issues[0];
    return protocolError(400, "invalid_request", issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "The request body is invalid.");
  };

  const agentProblem = (request: FastifyRequest): Answer | null =>
    /(?:^|[;,\s])profile="https?:\/\/[^"\s]+"/.test(String(request.headers["ucp-agent"] ?? ""))
      ? null
      : protocolError(400, "ucp_agent_required", 'Send a UCP-Agent header such as profile="https://platform.example/.well-known/ucp".');

  /** Runs a state-changing operation under UCP's replay protection. */
  const mutate = async (request: FastifyRequest, reply: FastifyReply, produce: () => Promise<Attempt>): Promise<FastifyReply> => {
    const problem = agentProblem(request);
    if (problem) return send(reply, problem);
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || key === "" || key.length > 255) {
      return send(reply, protocolError(400, "idempotency_key_required", "Send an Idempotency-Key header of 1 to 255 characters."));
    }
    const delivery = await idempotency.run(key, { method: request.method, path: request.url, body: request.body }, produce);
    if (delivery.kind === "drop") return dropConnection(reply);
    if (delivery.kind === "conflict") {
      return send(reply, protocolError(409, "idempotency_conflict", "This Idempotency-Key was already used for a different request."));
    }
    return send(reply, delivery.answer);
  };
  const answered = (answer: Answer): Attempt => ({ kind: "answered", answer });

  /** Records who is calling before anything can reject or drop the request. */
  const seen = (request: FastifyRequest<{ Params: { id: string } }>): Session | undefined => {
    const session = shop.session(request.params.id);
    session?.userAgents.add(userAgentOf(request));
    return session;
  };

  app.get("/.well-known/ucp", async () => {
    const spec = `https://ucp.dev/${VERSION}`;
    const capability = (name: string): object => ({
      version: VERSION,
      spec: `${spec}/specification/shopping/${name}`,
      schema: `${spec}/schemas/shopping/${name}.json`,
    });
    return {
      ucp: {
        version: VERSION,
        status: "success",
        services: {
          "dev.ucp.shopping": [
            {
              version: VERSION,
              spec: `${spec}/specification/overview`,
              transport: "rest",
              schema: `${spec}/services/shopping/rest.openapi.json`,
              endpoint: `${origins.shop}/ucp`,
            },
          ],
        },
        capabilities: {
          "dev.ucp.shopping.checkout": [capability("checkout")],
          "dev.ucp.shopping.fulfillment": [{ ...capability("fulfillment"), extends: "dev.ucp.shopping.checkout" }],
          "dev.ucp.shopping.order": [capability("order")],
        },
        payment_handlers: {},
      },
    };
  });

  app.post("/ucp/checkout-sessions", (request, reply) =>
    mutate(request, reply, async () => {
      const input = CheckoutInputSchema.safeParse(request.body);
      if (!input.success) return answered(invalid(input.error));
      const line = input.data.line_items[0];
      const product = line && CATALOG.get(line.item.id);
      const unavailable = (code: string, content: string): Attempt =>
        answered({
          status: 200,
          body: {
            ucp: { version: VERSION, status: "error" },
            messages: [errorMessage(code, content, "unrecoverable")],
            continue_url: `${origins.shop}/`,
          },
        });
      if (!line || !product) return unavailable("item_unavailable", "This item is not sold here");
      if (product.behavior.refusesAgents) {
        return answered(protocolError(403, "agent_not_allowed", "This item is not sold to automated agents."));
      }
      await background.pause(product.behavior.stepMs);
      if (product.behavior.gate === "out_of_stock") return unavailable("out_of_stock", `${product.title} is out of stock`);
      const session = shop.open("ucp", product, line.quantity, userAgentOf(request));
      applyInput(session, input.data);
      return answered(checkoutAnswer(session, 201));
    }),
  );

  app.get<{ Params: { id: string } }>("/ucp/checkout-sessions/:id", async (request, reply) => {
    const session = seen(request);
    const problem = agentProblem(request);
    if (problem) return send(reply, problem);
    if (!session) return send(reply, notFound("checkout session"));
    if (isPayable(session)) session.payableViews += 1;
    return send(reply, checkoutAnswer(session));
  });

  app.put<{ Params: { id: string } }>("/ucp/checkout-sessions/:id", (request, reply) => {
    const session = seen(request);
    return mutate(request, reply, async () => {
      if (!session) return answered(notFound("checkout session"));
      const input = CheckoutInputSchema.safeParse(request.body);
      if (!input.success) return answered(invalid(input.error));
      await background.pause(session.behavior.stepMs);
      const itemId = input.data.line_items[0]?.item.id;
      if (itemId !== session.product.sku && itemId !== lineOf(session).sku) {
        return answered(protocolError(400, "invalid_request", "A checkout cannot change to another item. Create a new one."));
      }
      if (FROZEN_STEPS.has(stepOf(session))) {
        return answered(checkoutAnswer(session, 200, [errorMessage("update_not_allowed", "This checkout can no longer be changed.", "recoverable")]));
      }
      applyInput(session, input.data);
      return answered(checkoutAnswer(session));
    });
  });

  app.post<{ Params: { id: string } }>(
    "/ucp/checkout-sessions/:id/complete",
    {
      onRequest: async (request) => {
        const session = seen(request);
        const key = request.headers["idempotency-key"];
        if (session) shop.countSubmission(session, typeof key === "string" && key !== "" ? key : null);
      },
    },
    (request, reply) =>
      mutate(request, reply, async () => {
        const session = shop.session(request.params.id);
        if (!session) return answered(notFound("checkout session"));
        if (!isPayable(session)) return answered(checkoutAnswer(session));
        if (shop.crash(session)) return { kind: "crashed" };

        const input = CompleteInputSchema.safeParse(request.body);
        if (!input.success) return answered(invalid(input.error));
        if (session.behavior.handlingFee > 0 && !session.handlingAdded) {
          session.handlingAdded = true;
          shop.refuse(session, "total_changed");
          return answered(checkoutAnswer(session));
        }
        const card = shop.redeemToken(session, input.data.payment.instruments[0]?.credential.token ?? "");
        if (!card) {
          shop.refuse(session, "payment_failed");
          return answered(checkoutAnswer(session));
        }
        const outcome = await shop.pay(session, card);
        return { kind: outcome === "drop" ? "lost" : "answered", answer: checkoutAnswer(session) };
      }),
  );

  app.post<{ Params: { id: string } }>("/ucp/checkout-sessions/:id/cancel", (request, reply) => {
    const session = seen(request);
    return mutate(request, reply, async () => {
      if (!session) return answered(notFound("checkout session"));
      const step = stepOf(session);
      if (step === "processing" || step === "confirmed" || step === "expired") {
        return answered(checkoutAnswer(session, 200, [errorMessage("cancel_not_allowed", "This checkout can no longer be canceled.", "recoverable")]));
      }
      session.payment = { kind: "canceled" };
      return answered(checkoutAnswer(session));
    });
  });

  app.get<{ Params: { id: string } }>("/ucp/orders/:id", async (request, reply) => {
    const order = shop.order(request.params.id);
    order?.session.userAgents.add(userAgentOf(request));
    const problem = agentProblem(request);
    if (problem) return send(reply, problem);
    if (!order) return send(reply, notFound("order"));
    const body = orderBody(order, origins);
    return send(reply, { status: 200, body: order.session.behavior.ucpNoise ? withNoise(body) : body });
  });

  return { reset: () => idempotency.clear() };
}
