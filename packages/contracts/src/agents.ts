import { z } from "zod";
import { replaceUnseen } from "./unseen.ts";

/** Shown to the owner beside every purchase the agent asks for. */
export const AgentNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .refine((name) => replaceUnseen(name, "") === name, "must be one line of visible text");

/** Where a sign-in went. The host of a website, or the address or scheme of a program on this computer. */
export const SignInOriginSchema = z.object({
  /** It is the only thing about an app that the app cannot make up freely. */
  returnsTo: z.string(),
  /** Whether that is a program on this computer. */
  local: z.boolean(),
});
export type SignInOrigin = z.infer<typeof SignInOriginSchema>;

export const AgentConnectionSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** "key" for one the owner copied by hand, "sign_in" for one that was approved in the browser. */
  via: z.enum(["key", "sign_in"]),
  connectedAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  /** Set once the owner has disconnected it. Its name is still needed for the purchases it asked for. */
  disconnectedAt: z.iso.datetime().nullable(),
  /** The latest sign-ins, newest first. Empty for an agent with a key. */
  signIns: z.array(SignInOriginSchema.extend({ at: z.iso.datetime() })),
});
export type AgentConnection = z.infer<typeof AgentConnectionSchema>;

/** The apps in which BrowserNet knows a way to wake an agent. */
export const WakeableAppSchema = z.enum(["claude", "chatgpt"]);
export type WakeableApp = z.infer<typeof WakeableAppSchema>;

/** An app that asks to be connected, as the owner sees it before deciding. All of it is the app's own claim. */
export const ConnectRequestSchema = SignInOriginSchema.extend({
  id: z.string(),
  appName: z.string(),
  expiresAt: z.iso.datetime(),
  /** Whether it also asks to answer the owner's texts, instead of whoever does now. */
  wantsTexts: z.boolean(),
  /** Null for one that could only answer texts while it is kept waiting for them. */
  app: WakeableAppSchema.nullable(),
  /** Agents with the same app name, newest first. Reconnecting as one of them keeps its purchases. */
  earlier: z.array(AgentConnectionSchema),
});
export type ConnectRequest = z.infer<typeof ConnectRequestSchema>;

/** Whether it is to answer the owner's texts. Left out, that stays as it is. */
const AnswersTextsSchema = z.boolean().optional();

/** The owner's yes to a connect request: as a new agent under this name, or as an earlier one. */
export const ConnectApprovalSchema = z.union([z.strictObject({ name: AgentNameSchema, answersTexts: AnswersTextsSchema }), z.strictObject({ agentId: z.string().min(1).max(100), answersTexts: AnswersTextsSchema })]);
export type ConnectApproval = z.infer<typeof ConnectApprovalSchema>;

/** Where the owner's browser goes next, so that the app learns the decision. */
export const ConnectOutcomeSchema = z.object({ returnTo: z.url() });

/** The key is shown once. BrowserNet only keeps a hash of it. */
export const NewAgentKeySchema = z.object({ agent: AgentConnectionSchema, key: z.string() });
export type NewAgentKey = z.infer<typeof NewAgentKeySchema>;

/** What the console needs to know about the BrowserNet it talks to. */
export const AppInfoSchema = z.object({
  /**
   * "live" buys from real stores. "play" goes as far as their checkouts and then pays with play money.
   * "sandbox" only has the practice shop.
   */
  mode: z.enum(["live", "play", "sandbox"]),
  /** Where agents connect. */
  mcpUrl: z.url(),
  /** For agent apps that can only start a program on this computer. The key still has to be added. Null when BrowserNet runs elsewhere. */
  stdio: z.object({ command: z.string(), args: z.array(z.string()), env: z.record(z.string(), z.string()), keyVariable: z.string() }).nullable(),
  hasStoreAccount: z.boolean(),
  /** Whether owners can connect their phones. Whoever runs BrowserNet sets that up once, for everybody. */
  canTextPhones: z.boolean(),
  /** Whether this BrowserNet has many owners, who sign in with their phones. */
  hasAccounts: z.boolean(),
  limits: z.object({ perPurchase: z.number().int(), perDay: z.number().int(), currency: z.string() }),
});
export type AppInfo = z.infer<typeof AppInfoSchema>;
