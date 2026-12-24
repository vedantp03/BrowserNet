import { OfferSchema, ProductSchema, TextMessageSchema } from "@browsernet/contracts";
import { z } from "zod";

const CandidateSchema = z.object({
  productId: ProductSchema.shape.id,
  merchantId: OfferSchema.shape.merchantId,
  sku: OfferSchema.shape.sku,
  options: OfferSchema.shape.options,
  hasChoices: z.boolean(),
});
export type Candidate = z.infer<typeof CandidateSchema>;

const SearchStateSchema = z.object({
  search: z.object({ query: z.string(), minPrice: z.number().optional(), maxPrice: z.number().optional() }),
  /** Below what the owner named, after they asked for something cheaper. For the item alone. */
  ceiling: z.number().optional(),
  /** The products that the owner has been shown, and the one that is being priced, so that none comes twice. */
  seen: z.array(z.string()).default([]),
  /** Priced and never shown, because something better was found. They may come up in another search. */
  passed: z.array(z.string()).default([]),
  /** Found and not shown yet. */
  candidates: z.array(CandidateSchema),
  cursor: z.string().nullable(),
  /** `isSettled` once the owner is asked about it whatever it costs: they picked it, or nothing better was found. */
  current: z.object({ purchaseId: z.string(), candidate: CandidateSchema, isSettled: z.boolean().default(false) }).nullable(),
  /** The least expensive one so far that delivery took over the limit. It stays open, for when nothing stays within it. */
  over: z.object({ purchaseId: z.string(), candidate: CandidateSchema, total: z.number() }).nullable().default(null),
  /** How many were found to be over the limit since the owner last answered. */
  priced: z.number().int().default(0),
  /** What the shown item comes in, once the owner has asked. */
  choices: z.array(z.object({ name: z.string(), labels: z.array(z.string()) })),
  /** Items in a row that no price could be had for. */
  failures: z.number().int(),
});
export type SearchState = z.infer<typeof SearchStateSchema>;

/** All that a restart must not lose. It holds the owner's address and payment links, so it is as private as a password. */
export const StateSchema = z.object({
  messages: z.array(TextMessageSchema),
  muted: z.boolean(),
  search: SearchStateSchema.nullable(),
  question: z
    .object({
      purchaseId: z.string(),
      /** Of the quote that was in the text. A YES approves this one and no other. */
      quoteHash: z.string(),
      askedAt: z.number(),
      /** Set when a YES came so soon that the owner was asked to repeat it. */
      repeated: z.boolean(),
      /** The text that last put it to the owner. A YES or a NO has to come after it. */
      messageId: z.string().default(""),
      /** The full question, or the text that asked for a second YES. How fast a YES came is counted from here. */
      askedIn: z.string().default(""),
    })
    .nullable(),
  /** Until when the last link for connecting Shop works. Null when there is none, or once it was used. */
  linkUntil: z.number().nullable().default(null),
  /** When the owner heard that Shop is connected. Null once they have answered a question after that. */
  connectedAt: z.number().nullable().default(null),
  /** The connection to Shop that the owner knows of, by the time it began. */
  connection: z.string().nullable().default(null),
  /** The last text that asked something about Shop. A yes or a no right after it is about Shop. */
  shopText: z.string().default(""),
  /** What to look for when the owner says so, because it may not have been meant as a search. */
  wanted: SearchStateSchema.shape.search.nullable().default(null),
  /** When the question before the current one ended. */
  lastEndedAt: z.number().nullable(),
  /** Whether that one ended before the owner had answered it. Their answer can then still come, however much later. */
  isAnswerDue: z.boolean().default(false),
  /** The keys of the news that the owner has had, by purchase. */
  told: z.array(z.tuple([z.string(), z.array(z.string())])),
  /** What the owner's agent has been given and not answered yet, or still has to be given. */
  unanswered: z.array(z.object({ from: z.enum(["owner", "browsernet"]), text: z.string() })).default([]),
  /** What the agent hears along with the next text, because it is no reason to say something by itself. */
  notes: z.array(z.string()).default([]),
  /** Whether the owner has heard that their agent is not there, since it last answered. */
  awaySaid: z.string().nullable().default(null),
  /** The latest texts from the phone that were dealt with. The service may deliver one twice. */
  taken: z.array(z.string()).default([]),
});
export type State = z.infer<typeof StateSchema>;

export const NEW_STATE: State = { messages: [], muted: false, search: null, question: null, linkUntil: null, connectedAt: null, connection: null, shopText: "", wanted: null, lastEndedAt: null, isAnswerDue: false, told: [], unanswered: [], notes: [], awaySaid: null, taken: [] };
