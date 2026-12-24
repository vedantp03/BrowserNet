import { z } from "zod";

/** For a BrowserNet that many people share. Each has an account of their own, and signs in with their phone. */

/** Digits of the code that goes to somebody's phone. */
export const CODE_LENGTH = 8;

export const PhoneSignInRequestSchema = z.strictObject({
  /** A phone number, or the email address that somebody uses for iMessage. */
  phone: z.string().trim().min(1).max(254),
  /** Needed once, for a new account. */
  invitation: z.string().trim().max(60).optional(),
});
export type PhoneSignInRequest = z.infer<typeof PhoneSignInRequestSchema>;

/** Whoever knows it can enter the code, so it only goes to the browser that asked. */
export const PhoneSignInIdSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const PhoneSignInSchema = z.object({
  id: PhoneSignInIdSchema,
  /**
   * "text_first" until they have texted BrowserNet, which has to come first. "not_imessage" when that text came as
   * an SMS. "code_sent" when a code is on its way, also for a number without an account, which gets none.
   * "ask_by_text" when browsers had too many codes sent to this phone, so that it has to ask for the next one itself.
   */
  state: z.enum(["text_first", "not_imessage", "code_sent", "ask_by_text", "trouble"]),
  /** Whether it makes an account. False for a number without one that nobody was invited with, as for one that has one. */
  isNew: z.boolean(),
  /** Whose phone it is, in words that do not give it away. */
  phone: z.string(),
  /** The number to text, and what to say. Null when nothing has to be texted. Without a number, it goes into the conversation that they have. */
  toText: z.object({ number: z.string().nullable(), text: z.string() }).nullable(),
  /** What a phone with an account can text at any time to get a code for this page. Null while an account is being made. */
  request: z.string().nullable(),
  /** From when on a new code can be sent. */
  resendAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  /** For "trouble": what is wrong, in words for the owner. */
  problem: z.string().nullable(),
});
export type PhoneSignIn = z.infer<typeof PhoneSignInSchema>;

/** Either works, or says in words for the owner why not. */
export const PhoneSignInAnswerSchema = z.union([z.object({ signIn: PhoneSignInSchema }), z.object({ problem: z.string() })]);
export type PhoneSignInAnswer = z.infer<typeof PhoneSignInAnswerSchema>;

export const PhoneCodeSchema = z.strictObject({
  code: z.string().trim().min(1).max(40),
  /** What the browser calls itself, so that the owner can tell their sign-ins apart. */
  browser: z.string().max(400).nullable(),
});
export type PhoneCode = z.infer<typeof PhoneCodeSchema>;

export const SessionTokenSchema = z.string().regex(/^bn_session_[A-Za-z0-9_-]{43}$/);
/** The session is what the browser keeps. `isNew` when this made the account. */
export const PhoneCodeAnswerSchema = z.union([z.object({ session: SessionTokenSchema, isNew: z.boolean() }), z.object({ problem: z.string() })]);
export type PhoneCodeAnswer = z.infer<typeof PhoneCodeAnswerSchema>;

export const AccountInfoSchema = z.object({
  phone: z.string(),
  createdAt: z.iso.datetime(),
  /** Every browser that is signed in. The one that asks comes first. */
  sessions: z.array(z.object({ browser: z.string().nullable(), signedInAt: z.iso.datetime(), lastUsedAt: z.iso.datetime(), isThis: z.boolean() })),
  /** Purchases that BrowserNet would stop looking after if the account were deleted now. Null when it cannot tell. */
  underWay: z.number().int().nullable(),
});
export type AccountInfo = z.infer<typeof AccountInfoSchema>;

export const NewInvitationSchema = z.object({ code: z.string(), expiresAt: z.iso.datetime() });
export type NewInvitation = z.infer<typeof NewInvitationSchema>;
