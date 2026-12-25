import { z } from "zod";
import { WakeableAppSchema } from "./agents.ts";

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

/** Agent programs that can be started for each text, on the computer that they are installed on. */
export const AGENT_PROGRAM_IDS = ["claude-code", "codex", "opencode", "openclaw"] as const;
export const AgentProgramIdSchema = z.enum(AGENT_PROGRAM_IDS);
export type AgentProgramId = z.infer<typeof AgentProgramIdSchema>;

/** What BrowserNet lets an agent do, by the names of its tools. */
export const SHOPPING_TOOLS = ["search_products", "get_product", "request_purchase", "list_purchases", "get_purchase", "wait_for_purchase", "get_receipt", "cancel_purchase"] as const;
/** For an agent that fetches the owner's texts itself. One that is started for each text gets them anyway. */
export const TEXT_TOOLS = ["wait_for_text", "answer_text"] as const;

/** What the program that answers texts calls its folder for a BrowserNet, on somebody's own computer. */
export const folderFor = (url: string): string =>
  new URL(url).host
    .replaceAll(/[^\w.-]/g, "_")
    // By a name of dots alone, a system knows the folders above.
    .replace(/^\.+$/, "_");

/** An agent that is started for the owner's texts goes by the name of its program with this behind it. */
export const BY_TEXT = ", by text";

/** The ID of a program on the computer that BrowserNet runs on, or of a connected agent. */
export const TextHelperIdSchema = z.string().min(1).max(100);
export type TextHelperId = z.infer<typeof TextHelperIdSchema>;

/**
 * `refused`: Claude does not let BrowserNet start the task. `limit`: it was started too often within an hour.
 * `failed`: Claude could not start it. `not_told`: the app that watches for texts could not be reached.
 * `silent`: it was started, and has not come for the text.
 */
export const WakeTroubleSchema = z.enum(["refused", "limit", "failed", "not_told", "silent"]);
export type WakeTrouble = z.infer<typeof WakeTroubleSchema>;

export const TextHelperOptionSchema = z.object({
  id: TextHelperIdSchema,
  name: z.string(),
  /** "program": BrowserNet starts it for each text. "agent": it is connected, and comes for the texts by itself. */
  kind: z.enum(["program", "agent"]),
  /** What the owner has to do before it can answer. Null when it can. */
  problem: z.string().nullable(),
  /** Whether it is waiting for texts or answering one right now. Always true for a program. */
  isListening: z.boolean(),
  /** Whether BrowserNet can wake it for a text when it is not. */
  canBeWoken: z.boolean(),
  /** The app that it is in, when BrowserNet knows a way to wake it there. */
  app: WakeableAppSchema.nullable(),
  /** What went wrong when BrowserNet last wanted to wake it. Null once it has come for a text again. */
  trouble: WakeTroubleSchema.nullable(),
});
export type TextHelperOption = z.infer<typeof TextHelperOptionSchema>;

export const TextHelpersSchema = z.object({
  /** Null for BrowserNet's fixed rules. */
  chosen: TextHelperIdSchema.nullable(),
  available: z.array(TextHelperOptionSchema),
});
export type TextHelpers = z.infer<typeof TextHelpersSchema>;

export const TextHelperChoiceSchema = z.strictObject({ id: TextHelperIdSchema.nullable() });

/**
 * A cloud task that the owner has made in Claude, which starts whenever BrowserNet calls its address. That
 * address is always Anthropic's own, so that the token goes nowhere else.
 */
export const ClaudeTaskSchema = z.strictObject({
  address: z.string().regex(/^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9_-]{1,100}\/fire$/),
  token: z.string().regex(/^sk-ant-[A-Za-z0-9_-]{20,300}$/),
});
export type ClaudeTask = z.infer<typeof ClaudeTaskSchema>;

export const ClaudeTaskSetupSchema = ClaudeTaskSchema.extend({ agentId: z.string().min(1).max(100) });
export type ClaudeTaskSetup = z.infer<typeof ClaudeTaskSetupSchema>;

/** Why it cannot be used. Everything is then as it was before. */
export const ClaudeTaskAnswerSchema = z.object({ problem: z.string().nullable() });

/** Who answers the owner's texts. */
export interface TextHelperChooser {
  list(): Promise<TextHelpers>;
  /** Tries the task, and has it wake this agent from now on. */
  wakeByTask(agentId: string, task: ClaudeTask): Promise<{ problem: string | null }>;
  /** Leaves everything as it was when the wanted one has a problem, which is in the answer. */
  choose(id: TextHelperId | null): Promise<TextHelpers>;
}

/** What the owner texted, for the agent of theirs that answers. */
export const TextTurnSchema = z.object({
  id: z.string(),
  /** With what BrowserNet adds, one line each. */
  text: z.string(),
  /** How to shop and to write. They can change with every text. */
  instructions: z.string(),
  /** After this, nobody waits for the answer any more. */
  expiresAt: z.iso.datetime(),
});
export type TextTurn = z.infer<typeof TextTurnSchema>;

export const MAX_TEXT_WAIT_MS = 25_000;
export const TextWaitSchema = z.strictObject({
  waitMs: z.number().int().min(0).max(MAX_TEXT_WAIT_MS),
  /**
   * The text that the agent still works on. Null when there is none, and left out by an agent that does not
   * say. An open text that is not named here got lost on its way, so it is handed out again.
   */
  workingOn: z.string().max(64).nullable().optional(),
});
export type TextWait = z.infer<typeof TextWaitSchema>;

export const TextWaitResultSchema = z.object({
  /** Whether the owner wants this agent to answer. If not, it learns nothing about their texts. */
  isChosen: z.boolean(),
  /** Null when no text came in that time. */
  turn: TextTurnSchema.nullable(),
  /** Whether nobody waits any more for the answer that it works on. */
  isOver: z.boolean(),
  /** Whether another session of this agent has a text already. Only for one that BrowserNet can wake, because its app can have started it twice. */
  isTaken: z.boolean(),
});
export type TextWaitResult = z.infer<typeof TextWaitResultSchema>;

export const TextAnswerSchema = z.strictObject({
  text: z.string().trim().min(1).max(4_000),
  /** Whether the text says why the agent cannot answer, and not what it answers. */
  isProblem: z.boolean().default(false),
});
export type TextAnswer = z.infer<typeof TextAnswerSchema>;

/** False when nobody waited for it any more. */
export const TextAnswerResultSchema = z.object({ isDelivered: z.boolean() });

/** Where an agent's app wants to hear that a text has come in (MCP Events, with Standard Webhooks). */
export const TextEventsSchema = z.strictObject({
  url: z.url({ protocol: /^https$/ }).max(2_000),
  secret: z.string().regex(/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/),
  /** Null to be told for as long as possible. */
  ttlMs: z.number().int().positive().nullable().optional(),
});
export type TextEvents = z.infer<typeof TextEventsSchema>;

export const TextEventsAnswerSchema = z.union([
  z.object({ id: z.string(), refreshBefore: z.iso.datetime() }),
  /** "not_chosen": the owner wants somebody else to answer. The other two are about the address. */
  z.object({ problem: z.enum(["not_chosen", "too_many", "challenge_failed", "timeout"]) }),
]);
export type TextEventsAnswer = z.infer<typeof TextEventsAnswerSchema>;

export const TextEventsEndSchema = TextEventsSchema.pick({ url: true });

/** The owner's texts, for the agents of theirs that come for them. */
export interface TextTurns {
  /** Resolves with the next text, or once the time is over, the owner has chosen somebody else, or has moved on from what it works on. An agent that is not chosen can wait for that too. */
  next(agentId: string, wait: TextWait, signal: AbortSignal): Promise<TextWaitResult>;
  answer(agentId: string, turnId: string, answer: TextAnswer): boolean;
  /** The agent has just done something other than waiting, so it is still at work. */
  heard(agentId: string): void;
}
