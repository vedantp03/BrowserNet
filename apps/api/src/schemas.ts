import {
  AuditEventSchema,
  MerchantSchema,
  PURCHASE_STATES,
  PurchaseSchema,
  PurchaseStateSchema,
} from "@browsernet/contracts";
import { z } from "zod";
import { ApiError } from "./errors.ts";

export const MAX_WAIT_MS = 25_000;
export const MAX_LIST_LIMIT = 200;

const StateListSchema = z
  .string()
  .max(200)
  .transform((value) => value.split(","))
  .pipe(z.array(PurchaseStateSchema).min(1).max(PURCHASE_STATES.length));

const WholeNumberSchema = z
  .string()
  .regex(/^\d{1,9}$/, "must be a whole number")
  .transform(Number);

export const NoQuerySchema = z.strictObject({});
/** A POST that takes no input may omit the body or send an empty object. */
export const NoBodySchema = z.strictObject({}).nullish();

export const PurchaseParamsSchema = z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "is not a purchase id") });

export const ListQuerySchema = z.strictObject({
  state: StateListSchema.optional(),
  limit: WholeNumberSchema.pipe(z.number().min(1).max(MAX_LIST_LIMIT)).optional(),
});

export const GetQuerySchema = z.strictObject({
  wait_ms: WholeNumberSchema.transform((ms) => Math.min(ms, MAX_WAIT_MS)).optional(),
  while: StateListSchema.optional(),
});

export const ApproveBodySchema = z.strictObject({
  quoteHash: z.string().regex(/^[0-9a-f]{64}$/, "must be the quoteHash of the current quote"),
});

export const IdempotencyKeySchema = z
  .string("the Idempotency-Key header is required")
  .regex(/^[\x21-\x7e]{1,200}$/, "must be 1 to 200 visible ASCII characters, sent once");

export const PublicMerchantsSchema = z.array(MerchantSchema.pick({ id: true, name: true, currency: true, routes: true }));
export const PurchaseListSchema = z.array(PurchaseSchema);
export const AuditSchema = z.object({ events: z.array(AuditEventSchema), intact: z.boolean() });

/** Validates one part of a request. The message names fields and rules, never the values that were sent. */
export function parseInput<S extends z.ZodType>(schema: S, value: unknown, part: string): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.slice(0, 3).map((issue) => {
    const path = [part, ...issue.path.map(String)].join(".");
    return `${path}: ${issue.message}`;
  });
  throw new ApiError(400, "INVALID_REQUEST", issues.join("; ").slice(0, 500));
}
