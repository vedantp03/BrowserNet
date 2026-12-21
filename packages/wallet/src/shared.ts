import { sha256Canonical, totalsAddUp, type SpendRequest } from "@browsernet/contracts";

/** Its message is always written here, never copied from a command, a file or a parser. */
export class WalletError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WalletError";
  }
}

const MIN_CONTEXT_LENGTH = 100;
const MAX_KEY_BYTES = 255;

export function checkSpendRequest(request: SpendRequest): void {
  const keyBytes = Buffer.byteLength(request.idempotencyKey, "utf8");
  if (keyBytes < 1 || keyBytes > MAX_KEY_BYTES) throw new WalletError(`The idempotency key must be 1 to ${MAX_KEY_BYTES} bytes`);
  if (request.context.length < MIN_CONTEXT_LENGTH) throw new WalletError(`The context must be at least ${MIN_CONTEXT_LENGTH} characters`);
  if (request.lines.length === 0) throw new WalletError("A spend needs at least one line");
  if (!totalsAddUp(request.totals)) throw new WalletError("The totals of this spend do not add up");
}

/**
 * Fingerprint of what is paid, to whom and for what. The context is left out: it is a description,
 * and rewording it on a retry must still find the same spend.
 */
export function spendTerms(request: SpendRequest): string {
  return sha256Canonical({
    merchantId: request.merchant.id,
    merchantOrigin: request.merchant.origin,
    lines: request.lines,
    totals: request.totals,
    currency: request.currency,
  });
}

export function differentTerms(): WalletError {
  return new WalletError("This idempotency key was already used for a spend with different terms");
}
