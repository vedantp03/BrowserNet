import {
  type AccountInfo,
  AccountInfoSchema,
  type NewInvitation,
  NewInvitationSchema,
  type PhoneCode,
  type PhoneCodeAnswer,
  PhoneCodeAnswerSchema,
  PhoneCodeSchema,
  type PhoneSignIn,
  type PhoneSignInAnswer,
  PhoneSignInAnswerSchema,
  PhoneSignInIdSchema,
  type PhoneSignInRequest,
  PhoneSignInRequestSchema,
  PhoneSignInSchema,
} from "@browsernet/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { callerOf } from "./api.ts";
import { ApiError } from "./errors.ts";
import type { Session } from "./people.ts";
import { NoBodySchema, NoQuerySchema, parseInput } from "./schemas.ts";

/** The accounts of a BrowserNet that many people share. */
export interface Accounts {
  isOperator(authorization: string | undefined): boolean;
  invite(): Promise<NewInvitation>;

  startSignIn(request: PhoneSignInRequest): Promise<PhoneSignInAnswer>;
  /** Null when there is no such sign-in, or not any more. */
  signIn(id: string): PhoneSignIn | null;
  sendNewCode(id: string): PhoneSignInAnswer | null;
  enterCode(id: string, entry: PhoneCode): Promise<PhoneCodeAnswer | null>;

  account(session: Session): Promise<AccountInfo>;
  signOut(session: Session): Promise<void>;
  signOutElsewhere(session: Session): Promise<void>;
  deleteAccount(session: Session): Promise<void>;
}

const ParamsSchema = z.strictObject({ id: PhoneSignInIdSchema });
const signInGone = (): ApiError => new ApiError(404, "NOT_FOUND", "This sign-in has ended. Start again");

function sessionOf(request: FastifyRequest): Session {
  const { session } = callerOf(request);
  if (session === null) throw new ApiError(403, "FORBIDDEN", "Only somebody who is signed in can do this");
  return session;
}

export async function accountRoutes(app: FastifyInstance, { accounts }: { accounts: Accounts }): Promise<void> {
  app.post("/v1/invitations", { config: { access: "operator" } }, async (request, reply) => {
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    return reply.code(201).send(NewInvitationSchema.parse(await accounts.invite()));
  });

  // Whoever signs in has no credential yet. The ID of the sign-in stands in for one, and only opens this one.
  app.post("/v1/phone-sign-ins", { config: { access: "public" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return PhoneSignInAnswerSchema.parse(await accounts.startSignIn(parseInput(PhoneSignInRequestSchema, request.body, "body")));
  });

  app.get("/v1/phone-sign-ins/:id", { config: { access: "public" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    const signIn = accounts.signIn(parseInput(ParamsSchema, request.params, "params").id);
    if (signIn === null) throw signInGone();
    return PhoneSignInSchema.parse(signIn);
  });

  app.post("/v1/phone-sign-ins/:id/new-code", { config: { access: "public" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    parseInput(NoBodySchema, request.body, "body");
    const answer = accounts.sendNewCode(parseInput(ParamsSchema, request.params, "params").id);
    if (answer === null) throw signInGone();
    return PhoneSignInAnswerSchema.parse(answer);
  });

  app.post("/v1/phone-sign-ins/:id/code", { config: { access: "public" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    const { id } = parseInput(ParamsSchema, request.params, "params");
    const answer = await accounts.enterCode(id, parseInput(PhoneCodeSchema, request.body, "body"));
    if (answer === null) throw signInGone();
    return PhoneCodeAnswerSchema.parse(answer);
  });

  app.get("/v1/account", { config: { access: "owner" } }, async (request) => {
    parseInput(NoQuerySchema, request.query, "query");
    return AccountInfoSchema.parse(await accounts.account(sessionOf(request)));
  });

  const actions = { "sign-out": accounts.signOut, "sign-out-elsewhere": accounts.signOutElsewhere, delete: accounts.deleteAccount };
  for (const [name, action] of Object.entries(actions)) {
    app.post(`/v1/account/${name}`, { config: { access: "owner" } }, async (request) => {
      parseInput(NoQuerySchema, request.query, "query");
      parseInput(NoBodySchema, request.body, "body");
      await action(sessionOf(request));
      return {};
    });
  }
}
