import { randomInt, randomUUID } from "node:crypto";
import {
  createCredentialHandle,
  CredentialAlreadyUsedError,
  Secret,
  type CardDetails,
  type Spend,
  type SpendStatus,
  type WalletAdapter,
} from "@browsernet/contracts";
import { checkSpendRequest, differentTerms, spendTerms, WalletError } from "./shared.ts";

export interface SandboxWalletOptions {
  /** "auto" approves at once, "deny" refuses at once, "manual" waits for approveSpend or denySpend. */
  approval?: "auto" | "deny" | "manual";
  clock?: () => Date;
}

export interface SandboxWallet extends WalletAdapter {
  readonly kind: "sandbox";
  /** Plays the owner's part in manual mode. Rejects unless the spend is pending or already approved. */
  approveSpend(id: string): Promise<Spend>;
  denySpend(id: string): Promise<Spend>;
}

const TEST_CARD_NUMBER = "4000009990001984";
const SPEND_TTL_MS = 30 * 60_000;

interface Entry {
  readonly id: string;
  readonly terms: string;
  readonly amount: number;
  readonly currency: string;
  readonly expiresAt: Date;
  readonly card: CardDetails;
  decision: "pending" | "approved" | "denied" | "cancelled";
  /** Shared by every handle of this spend, so only one of them can ever produce the card. */
  used: boolean;
}

export function createSandboxWallet(options: SandboxWalletOptions = {}): SandboxWallet {
  const mode = options.approval ?? "auto";
  const clock = options.clock ?? (() => new Date());
  const byId = new Map<string, Entry>();
  const byKey = new Map<string, Entry>();

  function find(id: string): Entry {
    const entry = byId.get(id);
    if (!entry) throw new WalletError("There is no such spend");
    return entry;
  }

  function statusOf(entry: Entry): SpendStatus {
    const open = entry.decision === "pending" || entry.decision === "approved";
    return open && clock().getTime() >= entry.expiresAt.getTime() ? "expired" : entry.decision;
  }

  function describe(entry: Entry): Spend {
    const status = statusOf(entry);
    return {
      id: entry.id,
      status,
      // `.invalid` never resolves: nothing serves this page, but callers see the same shape as with Link.
      approvalUrl: status === "pending" ? `https://sandbox-wallet.invalid/spends/${entry.id}` : null,
      amount: entry.amount,
      maxCharge: entry.amount,
      currency: entry.currency,
      expiresAt: entry.expiresAt.toISOString(),
    };
  }

  function assertSpendable(entry: Entry): void {
    if (entry.used) throw new CredentialAlreadyUsedError();
    const status = statusOf(entry);
    if (status !== "approved") throw new WalletError(`The card is only available for an approved spend, and this one is ${status}`);
  }

  function decide(id: string, decision: "approved" | "denied"): Spend {
    const entry = find(id);
    const status = statusOf(entry);
    if (status !== "pending" && status !== decision) throw new WalletError(`This spend is ${status} and can no longer be ${decision}`);
    entry.decision = decision;
    return describe(entry);
  }

  return {
    kind: "sandbox",

    async requestSpend(request) {
      checkSpendRequest(request);
      const terms = spendTerms(request);
      const existing = byKey.get(request.idempotencyKey);
      if (existing) {
        if (existing.terms !== terms) throw differentTerms();
        return describe(existing);
      }
      const now = clock();
      const entry: Entry = {
        id: `spend_${randomUUID()}`,
        terms,
        amount: request.totals.total,
        currency: request.currency,
        expiresAt: new Date(now.getTime() + SPEND_TTL_MS),
        card: {
          number: new Secret(TEST_CARD_NUMBER),
          cvc: new Secret(String(randomInt(0, 1000)).padStart(3, "0")),
          expMonth: 12,
          expYear: now.getUTCFullYear() + 3,
          name: "Sandbox Cardholder",
          postalCode: "94103",
        },
        decision: mode === "auto" ? "approved" : mode === "deny" ? "denied" : "pending",
        used: false,
      };
      byId.set(entry.id, entry);
      byKey.set(request.idempotencyKey, entry);
      return describe(entry);
    },

    async getSpend(id) {
      return describe(find(id));
    },

    async credential(id) {
      const entry = find(id);
      assertSpendable(entry);
      return createCredentialHandle({ brand: "visa", last4: TEST_CARD_NUMBER.slice(-4) }, async () => {
        // Checked again because the spend can expire, be cancelled or be used after the handle was issued.
        assertSpendable(entry);
        entry.used = true;
        return entry.card;
      });
    },

    async cancel(id) {
      // Spends live in memory, so one from before a restart is unknown here and already unusable.
      const entry = byId.get(id);
      if (!entry) return;
      const status = statusOf(entry);
      if (status === "pending" || status === "approved") entry.decision = "cancelled";
    },

    async approveSpend(id) {
      return decide(id, "approved");
    },

    async denySpend(id) {
      return decide(id, "denied");
    },
  };
}
