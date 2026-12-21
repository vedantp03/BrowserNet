import { chmod, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCredentialHandle,
  CredentialAlreadyUsedError,
  MinorUnitsSchema,
  Secret,
  type CardDetails,
  type Spend,
  type SpendRequest,
  type SpendStatus,
  type WalletAdapter,
} from "@browsernet/contracts";
import { z } from "zod";
import { linkArgs, pairText, plainText, runCommand, type CommandRunner, type LinkCommand } from "./link-cli.ts";
import { checkSpendRequest, differentTerms, spendTerms, WalletError } from "./shared.ts";

export interface LinkTestWalletOptions {
  /** Name or path of the Link CLI. */
  binary?: string;
  /** Parent of the short-lived card directories. Defaults to the system temporary directory. */
  workDir?: string;
  run?: CommandRunner;
}

const COMMAND_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_CARD_FILE_BYTES = 64 * 1024;

/**
 * The card numbers that Stripe's documentation shows for test mode. Any other number means the
 * request may not be in test mode after all, so it is refused.
 */
const TEST_CARD_NUMBERS = new Set(["4000009990001984", "4242424242424242"]);

const IdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const HttpsUrlSchema = z.url({ protocol: /^https$/ });
/** The docs show ISO 8601 for timestamps in responses and Unix seconds for `--expires-at`. */
const TimestampSchema = z.union([z.iso.datetime({ offset: true }).transform((text) => new Date(text)), z.number().int().positive().transform((s) => new Date(s * 1000))]);

const LinkSpendSchema = z.object({
  id: IdSchema,
  status: z.enum(["created", "pending_approval", "requires_action", "approved", "submitted", "succeeded", "failed", "denied", "expired", "canceled"]),
  amount: MinorUnitsSchema,
  currency: z.string().regex(/^[A-Za-z]{3}$/),
  buffer_amount: z.number().nullish(),
  merchant_url: z.string().nullish(),
  credential_type: z.string().nullish(),
  livemode: z.boolean().nullish(),
  recurring: z.unknown().optional(),
  approval_url: HttpsUrlSchema.nullish(),
  expires_at: TimestampSchema.nullish(),
  status_details: z
    .object({
      requires_action: z
        .object({ next_action: z.object({ resolution: z.string().nullish(), action_url: HttpsUrlSchema.nullish() }).nullish() })
        .nullish(),
    })
    .nullish(),
});
type LinkSpend = z.infer<typeof LinkSpendSchema>;
/** `create` and `retrieve` print a list that holds the one request. */
const LinkSpendOutputSchema = z.tuple([LinkSpendSchema]).transform(([spend]) => spend);

/** link-cli 1.7.1 answers this to `--buffer-amount`. Nothing has been created at that point. */
const NoBufferFlagSchema = z.object({ message: z.literal("Unknown flag: --buffer-amount") });

const CardSchema = z.object({
  brand: z.string().regex(/^[A-Za-z][A-Za-z ]{1,30}$/),
  number: z.string().regex(/^\d{13,19}$/),
  cvc: z.string().regex(/^\d{3,4}$/),
  exp_month: z.number().int().min(1).max(12),
  exp_year: z.number().int().min(2000).max(2100),
  billing_address: z.object({ name: z.string().min(1).max(120), postal_code: z.string().min(1).max(16) }),
  valid_until: TimestampSchema.nullish(),
});
/** The docs do not say whether the file holds the whole response or the card alone. */
const CardFileSchema = z.union([z.object({ card: CardSchema }).transform((file) => file.card), CardSchema]);

function nextAction(spend: LinkSpend) {
  return spend.status_details?.requires_action?.next_action;
}

function statusOf(spend: LinkSpend): SpendStatus {
  switch (spend.status) {
    case "created":
    case "pending_approval":
      return "pending";
    case "requires_action":
      return nextAction(spend)?.resolution === "auto_resume" ? "pending" : "failed";
    // The owner did approve these two. `credential` still refuses them, because their card is in use.
    case "submitted":
    case "succeeded":
    case "approved":
      return "approved";
    case "failed":
    case "denied":
    case "expired":
      return spend.status;
    case "canceled":
      return "cancelled";
  }
}

function describe(spend: LinkSpend): Spend {
  const status = statusOf(spend);
  const url = spend.status === "requires_action" ? nextAction(spend)?.action_url : spend.approval_url;
  return {
    id: spend.id,
    status,
    approvalUrl: status === "pending" ? (url ?? null) : null,
    amount: spend.amount,
    maxCharge: spend.amount + (spend.buffer_amount ?? 0),
    currency: spend.currency.toUpperCase(),
    expiresAt: spend.expires_at?.toISOString() ?? null,
  };
}

/** Parser errors quote their input, so they are dropped rather than wrapped. */
function parseJson<T>(text: string, schema: z.ZodType<T>, what: string): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new WalletError(`${what} is not valid JSON`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new WalletError(`${what} does not have the documented shape`);
  return parsed.data;
}

function isJson(text: string, schema: z.ZodType): boolean {
  try {
    return schema.safeParse(JSON.parse(text)).success;
  } catch {
    return false;
  }
}

function sameOrigin(url: string, origin: string): boolean {
  return URL.canParse(url) && new URL(url).origin === origin;
}

interface Terms {
  amount: number;
  /** The overcharge buffer that Link may have on this spend. Not 0 only when the CLI could not turn it off. */
  buffer: number;
  currency: string;
  merchantOrigin: string;
}

function isOver(spend: LinkSpend): boolean {
  const status = statusOf(spend);
  return status !== "pending" && status !== "approved";
}

/** Why this spend must not be used, or null. A buffer that Link does not report is never accepted. */
function objection(spend: LinkSpend, terms: Terms | undefined): string | null {
  if (isOver(spend)) return null;
  if (spend.livemode === true) return "it is not a test mode request";
  const buffer = terms?.buffer ?? 0;
  if (spend.buffer_amount !== buffer) {
    return buffer === 0 ? "Link did not confirm a zero overcharge buffer" : "its overcharge buffer changed after it was requested";
  }
  if (spend.recurring !== undefined && spend.recurring !== null) return "it is recurring";
  if (spend.credential_type != null && spend.credential_type !== "card") return "it is not for a card";
  if (!terms) return null;
  if (spend.amount !== terms.amount) return "its amount is not the approved total";
  if (spend.currency.toUpperCase() !== terms.currency) return "its currency is not the approved one";
  if (spend.merchant_url != null && !sameOrigin(spend.merchant_url, terms.merchantOrigin)) return "it names another merchant";
  return null;
}

function createFlags(request: SpendRequest, buffer: "none" | "automatic"): NonNullable<LinkCommand["flags"]> {
  const { totals } = request;
  const total = (type: string, label: string, amount: number) => ["--total", `type:${type},display_text:${label},amount:${amount}`] as const;
  return [
    ["--amount", String(totals.total)],
    ["--currency", request.currency.toLowerCase()],
    ...(buffer === "none" ? [["--buffer-amount", "0"] as const] : []),
    ["--credential-type", "card"],
    ["--merchant-name", plainText(request.merchant.name, 120)],
    ["--merchant-url", request.merchant.origin],
    ["--context", plainText(request.context, 1000)],
    ["--idempotency-key", request.idempotencyKey],
    ...request.lines.map(
      (line) => ["--line-item", `name:${pairText(line.title, 120)},unit_amount:${line.unitPrice},quantity:${line.quantity},sku:${pairText(line.sku, 64)}`] as const,
    ),
    total("subtotal", "Subtotal", totals.subtotal),
    total("shipping", "Shipping", totals.shipping),
    total("tax", "Tax", totals.tax),
    ...(totals.discount > 0 ? [total("discount", "Discount", totals.discount)] : []),
    total("total", "Total", totals.total),
  ];
}

class NoBufferFlag extends WalletError {
  constructor() {
    super("This version of the Link CLI cannot turn off the overcharge buffer");
  }
}

export function createLinkTestWallet(options: LinkTestWalletOptions = {}): WalletAdapter {
  const binary = options.binary ?? "link-cli";
  const workDir = options.workDir ?? tmpdir();
  const run = options.run ?? runCommand;

  const byKey = new Map<string, { terms: string; spendId: Promise<string> | null }>();
  /** Terms of the spends that were requested, and checked, by this process. */
  const termsById = new Map<string, Terms>();
  const blocked = new Set<string>();
  const used = new Set<string>();

  async function link(command: Omit<LinkCommand, "test">): Promise<string> {
    const args = linkArgs({ ...command, test: true });
    const label = `link-cli spend-request ${command.action}`;
    let result;
    try {
      result = await run(binary, args, { timeoutMs: COMMAND_TIMEOUT_MS, maxOutputBytes: MAX_OUTPUT_BYTES });
    } catch (error) {
      // An injected runner may put output into its error, so only our own messages pass.
      throw new WalletError(error instanceof WalletError ? `${label}: ${error.message}` : `${label} could not be run`);
    }
    if (result.exitCode !== 0) {
      if (command.action === "create" && isJson(result.stdout, NoBufferFlagSchema)) throw new NoBufferFlag();
      throw new WalletError(`${label} failed with exit code ${result.exitCode}`);
    }
    return result.stdout;
  }

  async function retrieve(id: string): Promise<LinkSpend> {
    if (!IdSchema.safeParse(id).success) throw new WalletError("This is not a Link spend request ID");
    const spend = parseJson(await link({ action: "retrieve", id }), LinkSpendOutputSchema, "The Link spend request");
    if (spend.id !== id) throw new WalletError("Link answered with a different spend request");
    return spend;
  }

  async function cancel(id: string): Promise<void> {
    // Recorded first: even if Link cannot be reached, this process never hands out the card.
    blocked.add(id);
    if (isOver(await retrieve(id))) return;
    let failure: unknown = new WalletError("Link did not cancel the spend request");
    try {
      await link({ action: "cancel", id });
    } catch (error) {
      failure = error;
    }
    if (!isOver(await retrieve(id))) throw failure;
  }

  async function refuse(id: string, reason: string): Promise<never> {
    await cancel(id).catch(() => undefined);
    throw new WalletError(`The Link spend was refused because ${reason}`);
  }

  async function create(request: SpendRequest): Promise<LinkSpend> {
    let automatic = false;
    const output = await link({ action: "create", flags: createFlags(request, "none") }).catch((error: unknown) => {
      if (!(error instanceof NoBufferFlag)) throw error;
      // Test mode charges nobody, so Link may keep its buffer here. A wallet for real money must refuse instead.
      automatic = true;
      return link({ action: "create", flags: createFlags(request, "automatic") });
    });
    const spend = parseJson(output, LinkSpendOutputSchema, "The Link spend request");
    const amount = request.totals.total;
    const reported = spend.buffer_amount ?? 0;
    // Link documents a buffer of at most the amount itself. Any other value is refused below.
    const buffer = automatic && Number.isSafeInteger(reported) && reported >= 0 && reported <= amount ? reported : 0;
    const terms: Terms = { amount, buffer, currency: request.currency, merchantOrigin: request.merchant.origin };
    const reason = objection(spend, terms);
    if (reason !== null) return refuse(spend.id, reason);
    termsById.set(spend.id, terms);
    return spend;
  }

  async function checkedRetrieve(id: string): Promise<LinkSpend> {
    const spend = await retrieve(id);
    const reason = objection(spend, termsById.get(id));
    if (reason !== null) return refuse(id, reason);
    return spend;
  }

  async function readCard(id: string): Promise<z.infer<typeof CardSchema>> {
    const directory = await mkdtemp(join(workDir, "browsernet-link-"));
    try {
      await chmod(directory, 0o700);
      const file = join(directory, "card.json");
      await link({ action: "retrieve", id, flags: [["--include", "card"], ["--output-file", file]] });
      const info = await lstat(file).catch(() => null);
      if (!info?.isFile()) throw new WalletError("Link did not write the card file");
      if ((info.mode & 0o777) !== 0o600) throw new WalletError("Link wrote the card file with the wrong permissions");
      if (info.size > MAX_CARD_FILE_BYTES) throw new WalletError("The Link card file is too large");
      return parseJson(await readFile(file, "utf8"), CardFileSchema, "The Link card file");
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => {
        throw new WalletError("The Link card file could not be deleted");
      });
    }
  }

  function assertUnspent(id: string, expiry: readonly (Date | null | undefined)[]): void {
    if (used.has(id)) throw new CredentialAlreadyUsedError();
    if (blocked.has(id)) throw new WalletError("This spend was cancelled");
    if (expiry.some((at) => at != null && at.getTime() <= Date.now())) throw new WalletError("This spend has expired");
  }

  return {
    kind: "link-test",

    async requestSpend(request) {
      checkSpendRequest(request);
      const terms = spendTerms(request);
      let entry = byKey.get(request.idempotencyKey);
      if (entry && entry.terms !== terms) throw differentTerms();
      if (entry?.spendId) return describe(await checkedRetrieve(await entry.spendId));

      entry ??= { terms, spendId: null };
      const current = entry;
      byKey.set(request.idempotencyKey, current);
      const created = create(request);
      current.spendId = created.then((spend) => spend.id);
      // After a failure the next call creates again. Link returns the original request for the same key.
      current.spendId.catch(() => {
        current.spendId = null;
      });
      return describe(await created);
    },

    async getSpend(id) {
      return describe(await checkedRetrieve(id));
    },

    async credential(id) {
      if (!termsById.has(id)) throw new WalletError("This spend was not requested by this wallet, so its terms cannot be checked");
      assertUnspent(id, []);
      const spend = await checkedRetrieve(id);
      if (spend.status !== "approved") throw new WalletError(`The card is only available for an approved spend, and this one is ${spend.status}`);
      assertUnspent(id, [spend.expires_at]);

      const card = await readCard(id);
      if (!TEST_CARD_NUMBERS.has(card.number)) throw new WalletError("Link returned a card that is not a known test card");
      const expiry = [spend.expires_at, card.valid_until];
      assertUnspent(id, expiry);
      const details: CardDetails = {
        number: new Secret(card.number),
        cvc: new Secret(card.cvc),
        expMonth: card.exp_month,
        expYear: card.exp_year,
        name: card.billing_address.name,
        postalCode: card.billing_address.postal_code,
      };
      return createCredentialHandle({ brand: card.brand, last4: card.number.slice(-4) }, async () => {
        assertUnspent(id, expiry);
        used.add(id);
        return details;
      });
    },

    cancel,
  };
}
