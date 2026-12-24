import { SandboxRouteSchema, type LedgerEntry } from "@browsernet/contracts";
import { z } from "zod";
import { messageOf } from "./message.ts";

const count = z.number().int().min(0);

const LedgerEntrySchema = z.object({
  sessionId: z.string().min(1),
  route: SandboxRouteSchema,
  sku: z.string().min(1),
  submits: count,
  distinctSubmits: count,
  orders: z.array(z.object({ id: z.string().min(1), total: count, charged: count, refunded: count, status: z.enum(["placed", "cancelled"]) })),
  userAgents: z.array(z.string()),
}) satisfies z.ZodType<LedgerEntry>;

/** The merchant's own record. Only the eval may read it. */
export async function readLedger(sandboxOrigin: string): Promise<LedgerEntry[]> {
  const response = await fetch(new URL("/__sandbox/ledger", sandboxOrigin), { redirect: "error", signal: AbortSignal.timeout(10_000) }).catch((error: unknown) => {
    throw new Error(`The sandbox ledger did not answer: ${messageOf(error)}`, { cause: error });
  });
  if (!response.ok) throw new Error(`The sandbox ledger answered ${response.status}`);
  const parsed = z.array(LedgerEntrySchema).safeParse(await response.json());
  if (!parsed.success) throw new Error("The sandbox ledger does not match the contract");
  return parsed.data;
}

export const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/** Adds up every session a purchase caused, because two sessions with one submission each are still a double submit. */
export function tally(rows: readonly LedgerEntry[]) {
  const orders = rows.flatMap((row) => row.orders);
  return {
    submits: sum(rows.map((row) => row.submits)),
    distinctSubmits: sum(rows.map((row) => row.distinctSubmits)),
    orders,
    charged: sum(orders.map((order) => order.charged)),
    net: sum(orders.map((order) => order.charged - order.refunded)),
  };
}
