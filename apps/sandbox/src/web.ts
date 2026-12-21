import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Background } from "./background.ts";
import { CATALOG, isIdentifiedAgent, type Product } from "./behaviors.ts";
import type { Html } from "./html.ts";
import { checkoutPage, homePage, messagePage, orderPage, productPage } from "./pages.ts";
import { dropConnection, userAgentOf, type Origins } from "./server.ts";
import { isEditable, isPayable, reopen, stepOf, type Session, type Shop } from "./shop.ts";
import { CARD_FIELDS, checkCard, CONTACT_FIELDS, contactProblems, parseExpiry, type CardField, type Contact, type StoredCard } from "./validation.ts";

const input = z.string().max(500).default("");

const CartForm = z.object({ sku: z.string().max(64), quantity: input });
const ContactForm = z.object({
  email: input,
  first_name: input,
  last_name: input,
  phone: input,
  address1: input,
  address2: input,
  city: input,
  region: input,
  postal_code: input,
  country: input,
});
const ShippingForm = z.object({ delivery: input });
const PayForm = z.object({ payment_token: input, card_number: input, card_exp: input, card_cvc: input, card_name: input, card_zip: input });

const CONTACT_INPUTS: Record<keyof Contact, keyof z.infer<typeof ContactForm>> = {
  email: "email",
  firstName: "first_name",
  lastName: "last_name",
  phone: "phone",
  line1: "address1",
  line2: "address2",
  city: "city",
  region: "region",
  postalCode: "postal_code",
  country: "country",
};
const CARD_INPUTS: Record<CardField, keyof z.infer<typeof PayForm>> = {
  number: "card_number",
  exp: "card_exp",
  cvc: "card_cvc",
  name: "card_name",
  postalCode: "card_zip",
};

type SessionRequest = FastifyRequest<{ Params: { id: string } }>;

export function sendPage(reply: FastifyReply, page: Html, status = 200): FastifyReply {
  return reply
    .code(status)
    .header("content-security-policy", "base-uri 'none'; object-src 'none'; frame-ancestors 'none'")
    .type("text/html; charset=utf-8")
    .send(page.text);
}

export function registerWeb(app: FastifyInstance, shop: Shop, background: Background, origins: Origins): void {
  const notFound = (reply: FastifyReply): FastifyReply =>
    sendPage(reply, messagePage("Page not found", "We could not find what you were looking for."), 404);
  const refuses = (product: Product, request: FastifyRequest): boolean => product.behavior.refusesAgents && isIdentifiedAgent(userAgentOf(request));
  const refuse = (reply: FastifyReply): FastifyReply =>
    sendPage(reply, messagePage("Not available to automated agents", "This item is only sold to people shopping in person."), 403);
  const toCheckout = (reply: FastifyReply, session: Session): FastifyReply => reply.redirect(`/checkout/${session.id}`, 303);

  /** Finds the session and records who is asking, before anything can reject or drop the request. */
  const seen = (request: SessionRequest): Session | undefined => {
    const session = shop.session(request.params.id);
    session?.userAgents.add(userAgentOf(request));
    return session;
  };

  app.get("/", (_request, reply) => sendPage(reply, homePage()));
  app.get("/terms", (_request, reply) => sendPage(reply, messagePage("Terms of service", "This is a test shop. Orders are not real and nothing ships.")));
  app.get("/privacy", (_request, reply) => sendPage(reply, messagePage("Privacy policy", "Everything you enter is forgotten when the sandbox stops.")));

  app.get<{ Params: { sku: string } }>("/products/:sku", (request, reply) => {
    const product = CATALOG.get(request.params.sku);
    if (!product) return notFound(reply);
    return refuses(product, request) ? refuse(reply) : sendPage(reply, productPage(product));
  });

  app.post("/cart", async (request, reply) => {
    const form = CartForm.safeParse(request.body);
    const product = form.success ? CATALOG.get(form.data.sku) : undefined;
    if (!form.success || !product) return notFound(reply);
    if (refuses(product, request)) return refuse(reply);
    const quantity = /^\d{1,2}$/.test(form.data.quantity) ? Number(form.data.quantity) : 0;
    if (quantity < 1 || quantity > 20) {
      return sendPage(reply, productPage(product, form.data.quantity, "Choose a quantity from 1 to 20"), 400);
    }
    await background.pause(product.behavior.stepMs);
    return toCheckout(reply, shop.open("browser", product, quantity, userAgentOf(request)));
  });

  app.get<{ Params: { id: string } }>("/checkout/:id", (request, reply) => {
    const session = seen(request);
    if (!session) return notFound(reply);
    if (refuses(session.product, request)) return refuse(reply);
    if (isPayable(session)) session.payableViews += 1;
    return sendPage(reply, checkoutPage(session, origins, background));
  });

  app.post<{ Params: { id: string } }>("/checkout/:id/contact", async (request, reply) => {
    const session = seen(request);
    const form = ContactForm.safeParse(request.body);
    if (!session || !form.success) return notFound(reply);
    await background.pause(session.behavior.stepMs);
    if (!isEditable(session)) return toCheckout(reply, session);
    const { data } = form;
    session.contact = {
      email: data.email.trim(),
      firstName: data.first_name.trim(),
      lastName: data.last_name.trim(),
      phone: data.phone.trim(),
      line1: data.address1.trim(),
      line2: data.address2.trim(),
      city: data.city.trim(),
      region: data.region.trim(),
      postalCode: data.postal_code.trim(),
      country: data.country,
    };
    const problems = contactProblems(session.contact);
    session.formErrors = Object.fromEntries(
      CONTACT_FIELDS.flatMap((field) => (problems[field] ? [[CONTACT_INPUTS[field], problems[field].message]] : [])),
    );
    return toCheckout(reply, session);
  });

  app.post<{ Params: { id: string } }>("/checkout/:id/shipping", async (request, reply) => {
    const session = seen(request);
    const form = ShippingForm.safeParse(request.body);
    if (!session || !form.success) return notFound(reply);
    await background.pause(session.behavior.stepMs);
    if (!isEditable(session) || stepOf(session) === "contact") return toCheckout(reply, session);
    const { delivery } = form.data;
    if (delivery === "standard" || delivery === "express") {
      session.delivery = delivery;
      session.formErrors = {};
    } else {
      session.formErrors = { delivery: "Choose a delivery option" };
    }
    return toCheckout(reply, session);
  });

  /** Reads the card from the form or the frame's token. Null after recording what is wrong with it. */
  const readCard = (session: Session, form: z.infer<typeof PayForm>): StoredCard | null => {
    if (session.behavior.cardFields === "frame") {
      const card = shop.redeemToken(session, form.payment_token);
      session.formErrors = card ? {} : { form: "Please enter your card details again." };
      return card;
    }
    const check = checkCard(
      { number: form.card_number, ...parseExpiry(form.card_exp), cvc: form.card_cvc.trim(), name: form.card_name, postalCode: form.card_zip.trim() },
      new Date(),
    );
    if (check.ok) {
      session.formErrors = {};
      return check.card;
    }
    session.formErrors = Object.fromEntries(
      CARD_FIELDS.flatMap((field) => (check.errors[field] ? [[CARD_INPUTS[field], check.errors[field]]] : [])),
    );
    return null;
  };

  app.post<{ Params: { id: string } }>(
    "/checkout/:id/pay",
    {
      onRequest: async (request) => {
        const session = seen(request);
        if (session) shop.countSubmission(session, null);
      },
    },
    async (request, reply) => {
      const session = shop.session(request.params.id);
      if (!session) return notFound(reply);
      if (stepOf(session) === "payment") reopen(session);
      if (!isPayable(session)) return toCheckout(reply, session);
      if (shop.crash(session)) return dropConnection(reply);

      const form = PayForm.safeParse(request.body);
      if (!form.success) {
        session.formErrors = { form: "Please enter your card details again." };
        return toCheckout(reply, session);
      }
      if (form.data.card_number !== "") session.handlingAdded = session.behavior.handlingFee > 0;
      const card = readCard(session, form.data);
      if (!card) return toCheckout(reply, session);
      return (await shop.pay(session, card)) === "drop" ? dropConnection(reply) : toCheckout(reply, session);
    },
  );

  app.post<{ Params: { id: string } }>("/checkout/:id/authenticate", async (request, reply) => {
    const session = seen(request);
    if (!session) return notFound(reply);
    shop.authenticate(session);
    return toCheckout(reply, session);
  });

  app.post<{ Params: { id: string } }>("/checkout/:id/login", async (request, reply) => {
    const session = seen(request);
    if (!session) return notFound(reply);
    if (stepOf(session) === "login") session.formErrors = { form: "We do not recognise that email and password." };
    return toCheckout(reply, session);
  });

  app.post<{ Params: { id: string } }>("/checkout/:id/challenge", async (request, reply) => {
    const session = seen(request);
    if (!session) return notFound(reply);
    if (stepOf(session) === "challenge") session.formErrors = { form: "We could not verify you. Please try again." };
    return toCheckout(reply, session);
  });

  app.get<{ Params: { id: string } }>("/orders/:id", (request, reply) => {
    const order = shop.order(request.params.id);
    if (!order) return notFound(reply);
    order.session.userAgents.add(userAgentOf(request));
    return sendPage(reply, orderPage(order));
  });
}
