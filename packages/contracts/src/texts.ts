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

export const TextConversationSchema = z.object({
  /** Oldest first. Only the latest ones are kept. */
  messages: z.array(TextMessageSchema),
  /** Whether an answer is on its way. */
  working: z.boolean(),
});
export type TextConversation = z.infer<typeof TextConversationSchema>;

export const IncomingTextSchema = z.strictObject({ text: z.string().trim().min(1).max(500) });

/**
 * Shopping by text message. Whoever calls `receive` vouches that the text comes from the owner: a YES in it
 * approves a purchase.
 */
export interface TextLine {
  conversation(): TextConversation;
  /** Takes the text and returns at once. The answer follows in the conversation. */
  receive(text: string): Promise<TextConversation>;
}
