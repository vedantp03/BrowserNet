import { z } from "zod";

/** The agent that shops for the owner when they text. Its purchases carry this ID. It has no key, so nobody can sign in as it. */
export const TEXT_AGENT = { id: "agent-texts", name: "BrowserNet, for your texts" } as const;

export const TextMessageSchema = z.object({
  id: z.string(),
  at: z.iso.datetime(),
  from: z.enum(["owner", "browsernet"]),
  text: z.string().min(1).max(4_000),
});
export type TextMessage = z.infer<typeof TextMessageSchema>;

export const PhoneStatusSchema = z.object({
  /** "waiting": it works, and the owner has to send the first text. */
  state: z.enum(["connecting", "waiting", "connected", "trouble"]),
  /** Which number or address of the owner's it listens to, without showing all of it. */
  owner: z.string(),
  /** The number that the owner texts. Null when BrowserNet could not find it out. */
  number: z.string().nullable(),
  /** What went wrong, or what the owner should know. In full sentences. */
  problem: z.string().nullable(),
});
export type PhoneStatus = z.infer<typeof PhoneStatusSchema>;

export const TextConversationSchema = z.object({
  /** Oldest first. Only the latest ones are kept. */
  messages: z.array(TextMessageSchema),
  /** Whether an answer is on its way. */
  working: z.boolean(),
  /** The owner's agent that answers. Null when BrowserNet answers by fixed rules. */
  answeredBy: z.string().nullable(),
  /** The connection to the owner's real phone. Null when there is none. */
  phone: PhoneStatusSchema.nullable(),
});
export type TextConversation = z.infer<typeof TextConversationSchema>;

export const IncomingTextSchema = z.strictObject({
  text: z.string().trim().min(1).max(500),
  /** The latest message that the owner had in front of them. A YES cannot be for one that came after it. Null when there was none. */
  seen: TextMessageSchema.shape.id.max(200).nullable(),
});
export type IncomingText = z.infer<typeof IncomingTextSchema>;

/**
 * Shopping by text message. Whoever calls `receive` vouches that the text comes from the owner: a YES in it
 * approves a purchase.
 */
export interface TextLine {
  conversation(): TextConversation;
  /** Takes the text and returns at once. The answer follows in the conversation. */
  receive(text: IncomingText): Promise<TextConversation>;
}

export const PhoneSetupSchema = z.strictObject({
  /** The phone number or Apple Account email that the owner texts from. */
  owner: z.string().trim().min(1).max(320),
});
export type PhoneSetup = z.infer<typeof PhoneSetupSchema>;

export const PhoneAnswerSchema = z.object({
  /** Why it was not connected. Everything is then as it was before. */
  problem: z.string().nullable(),
});
export type PhoneAnswer = z.infer<typeof PhoneAnswerSchema>;

export interface PhoneConnector {
  connect(setup: PhoneSetup): Promise<PhoneAnswer>;
  /** Forgets the number too. */
  disconnect(): Promise<PhoneAnswer>;
}

/** An agent of the owner's that BrowserNet can start for each text. */
export const TextHelperIdSchema = z.enum(["claude-code"]);
export type TextHelperId = z.infer<typeof TextHelperIdSchema>;

export const TextHelpersSchema = z.object({
  /** Null for BrowserNet's fixed rules. */
  chosen: TextHelperIdSchema.nullable(),
  available: z.array(
    z.object({
      id: TextHelperIdSchema,
      name: z.string(),
      /** What the owner has to do before it can answer. Null when it can. */
      problem: z.string().nullable(),
    }),
  ),
});
export type TextHelpers = z.infer<typeof TextHelpersSchema>;

export const TextHelperChoiceSchema = z.strictObject({ id: TextHelperIdSchema.nullable() });

/** Who answers the owner's texts. */
export interface TextHelperChooser {
  list(): Promise<TextHelpers>;
  /** Leaves everything as it was when the wanted one has a problem, which is in the answer. */
  choose(id: TextHelperId | null): Promise<TextHelpers>;
}
