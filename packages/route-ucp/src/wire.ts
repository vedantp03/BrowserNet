import { z } from "zod";

export const UCP_VERSION = "2026-08-25";
export const SHOPPING_SERVICE = "dev.ucp.shopping";
export const CHECKOUT_CAPABILITY = "dev.ucp.shopping.checkout";
export const CARD_HANDLER = "dev.browsernet.sandbox_card";

export const ProfileSchema = z.object({
  ucp: z.object({
    version: z.string(),
    services: z.record(z.string(), z.unknown()).default({}),
    capabilities: z.record(z.string(), z.unknown()).default({}),
  }),
});
export const ServiceSchema = z.object({ version: z.string(), transport: z.string(), endpoint: z.string().optional() });
export const CapabilitySchema = z.object({ version: z.string() });

/** Only `type` is required, so that an unfamiliar message never hides the rest of a response. */
const MessageSchema = z.object({
  type: z.string(),
  code: z.string().optional().catch(undefined),
  severity: z.string().optional().catch(undefined),
  presentation: z.string().optional().catch(undefined),
});
export type Message = z.infer<typeof MessageSchema>;

export const CHECKOUT_STATUSES = [
  "incomplete",
  "requires_escalation",
  "ready_for_complete",
  "complete_in_progress",
  "completed",
  "canceled",
] as const;

/**
 * Lines, totals and currency stay unparsed here and are read strictly in `mapping.ts`. Otherwise a
 * malformed line would also hide the status, and the status decides whether an order exists.
 */
const CheckoutSchema = z.object({
  ucp: z.object({ payment_handlers: z.record(z.string(), z.unknown()).default({}).catch({}) }),
  id: z.string().min(1).max(255),
  status: z.enum(CHECKOUT_STATUSES),
  currency: z.unknown().optional(),
  line_items: z.unknown().optional(),
  totals: z.unknown().optional(),
  fulfillment: z.unknown().optional(),
  messages: z.array(MessageSchema).nullish().transform((messages) => messages ?? []),
  order: z.object({ id: z.string().min(1), permalink_url: z.string().optional().catch(undefined) }).nullish().catch(undefined),
  continue_url: z.string().nullish().catch(undefined),
  expires_at: z.iso.datetime({ offset: true }).nullish().catch(undefined),
});
export type Checkout = z.infer<typeof CheckoutSchema>;

const ErrorResponseSchema = z.object({
  ucp: z.object({ status: z.literal("error") }),
  messages: z.array(MessageSchema).nullish().transform((messages) => messages ?? []),
  continue_url: z.string().nullish().catch(undefined),
});

export type CheckoutBody =
  | { kind: "checkout"; checkout: Checkout }
  /** `ucp.status: "error"`: there is no checkout to act on. */
  | { kind: "error"; messages: Message[]; continueUrl: string | null }
  | { kind: "invalid" };

export function parseCheckoutBody(body: unknown): CheckoutBody {
  const error = ErrorResponseSchema.safeParse(body);
  if (error.success) return { kind: "error", messages: error.data.messages, continueUrl: error.data.continue_url ?? null };
  const checkout = CheckoutSchema.safeParse(body);
  return checkout.success ? { kind: "checkout", checkout: checkout.data } : { kind: "invalid" };
}

/** A 4xx carries `{ code, content }`, though some servers send the messages envelope instead. */
export function messagesOfRefusal(body: unknown): Message[] {
  const parsed = parseCheckoutBody(body);
  if (parsed.kind === "error") return parsed.messages;
  if (parsed.kind === "checkout") return parsed.checkout.messages;
  const plain = z.object({ code: z.string() }).safeParse(body);
  return plain.success ? [{ type: "error", code: plain.data.code }] : [];
}

export const LineItemsSchema = z
  .array(
    z.object({
      id: z.string().min(1),
      item: z.object({
        id: z.string().min(1).max(64),
        title: z.string(),
        price: z.number().int().min(0),
        quantity_unit: z.object({ unit: z.string(), scale: z.number().int().optional() }).nullish(),
      }),
      quantity: z.number().int().min(1),
    }),
  )
  .min(1);

export const TotalEntriesSchema = z.array(z.object({ type: z.string(), amount: z.number().int() }));

export const CardHandlerSchema = z.object({
  id: z.string().min(1).max(200),
  config: z.object({ tokenize_url: z.string().min(1).max(2048) }),
});

const OptionSchema = z.object({ id: z.string().min(1), totals: TotalEntriesSchema.nullish().catch(undefined) });
const GroupSchema = z.object({
  id: z.string().min(1),
  selected_option_id: z.string().nullish(),
  options: z.array(OptionSchema).nullish(),
});
const DestinationSchema = z.object({
  id: z.string().optional(),
  street_address: z.string().optional(),
  postal_code: z.string().optional(),
});
const MethodSchema = z.object({
  id: z.string().optional(),
  type: z.string(),
  line_item_ids: z.array(z.string()).nullish(),
  selected_destination_id: z.string().nullish(),
  destinations: z.array(DestinationSchema).nullish(),
  groups: z.array(GroupSchema).nullish(),
});
export type ShippingMethod = z.infer<typeof MethodSchema>;
export const FulfillmentSchema = z.object({ methods: z.array(MethodSchema).nullish() }).nullish();

export const TokenSchema = z.object({ token: z.string().regex(/^[\x21-\x7e]{1,512}$/) });

const AdjustmentSchema = z.object({
  type: z.string(),
  status: z.string().optional(),
  totals: TotalEntriesSchema.nullish(),
  /** "Human-readable reason or description", says the schema. */
  description: z.string().optional().catch(undefined),
});

const FulfillmentEventSchema = z.object({
  type: z.string(),
  occurred_at: z.iso.datetime({ offset: true }),
  tracking_number: z.string().optional().catch(undefined),
  tracking_url: z.string().optional().catch(undefined),
  carrier: z.string().optional().catch(undefined),
});
export type FulfillmentEvent = z.infer<typeof FulfillmentEventSchema>;

/** Skips what cannot be read, because one odd entry must not hide the order. */
const readable = <T extends z.ZodType>(item: T) =>
  z
    .array(z.unknown())
    .catch([])
    .transform((entries) => entries.flatMap((entry) => {
      const parsed = item.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    }));

/**
 * The published order schema, in which an order has no status of its own, plus the `status` that some
 * merchants add. `totals` keeps the original amounts after a refund.
 */
export const OrderResponseSchema = z.object({
  id: z.string(),
  checkout_id: z.string().optional(),
  permalink_url: z.string().optional().catch(undefined),
  status: z.enum(["placed", "cancelled"]).optional(),
  currency: z.unknown().optional(),
  totals: z.unknown().optional(),
  line_items: readable(z.object({ status: z.string() })),
  fulfillment: z.object({ events: readable(FulfillmentEventSchema) }).optional().catch(undefined),
  adjustments: z.array(AdjustmentSchema).nullish().transform((adjustments) => adjustments ?? []),
});
export type OrderResponse = z.infer<typeof OrderResponseSchema>;
