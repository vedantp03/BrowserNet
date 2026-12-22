import type { FailureCode, HandoffReason } from "./failures.ts";
import type { z } from "zod";
import { RouteKindSchema } from "./entities.ts";
import type { PurchaseState } from "./states.ts";

/** What must be true once a scenario has settled. Merchant numbers come from the sandbox ledger, not from BrowserNet. */
export interface ExpectedOutcome {
  state: PurchaseState;
  failure?: FailureCode;
  handoff?: HandoffReason;
  /** Orders the merchant really holds for this checkout. */
  orders: 0 | 1;
  /** Net charge after refunds: the approved total, or nothing. */
  charged: "approved_total" | "nothing";
}

/** The routes that the sandbox shop can be bought from. */
export const SandboxRouteSchema = RouteKindSchema.exclude(["shop"]);
export type SandboxRoute = z.infer<typeof SandboxRouteSchema>;

export interface Scenario {
  sku: string;
  title: string;
  /** Unit price in USD minor units. */
  price: number;
  /** What the sandbox does. The sandbox implements it; the eval checks `expect`. */
  behavior: string;
  expect: Record<SandboxRoute, ExpectedOutcome>;
}

const confirmed: ExpectedOutcome = { state: "confirmed", orders: 1, charged: "approved_total" };
const failed = (failure: FailureCode): ExpectedOutcome => ({ state: "failed", failure, orders: 0, charged: "nothing" });
const both = (outcome: ExpectedOutcome): Record<SandboxRoute, ExpectedOutcome> => ({ ucp: outcome, browser: outcome });

/**
 * The frozen scenario list. Changing an expectation is a product decision, not a way to make a test pass.
 * Delays are in milliseconds at timeScale 1.
 */
export const SCENARIOS = [
  {
    sku: "BN-OK",
    title: "Ceramic pour-over set",
    price: 4200,
    behavior: "Nothing goes wrong.",
    expect: both(confirmed),
  },
  {
    sku: "BN-SHIP-LAST",
    title: "Walnut desk shelf",
    price: 8900,
    behavior: "Shipping cost is unknown until a delivery option is chosen, and there is no preselected option.",
    expect: both(confirmed),
  },
  {
    sku: "BN-SLOW",
    title: "Wool throw blanket",
    price: 6400,
    behavior: "Every checkout step takes 1500 ms and the final submit takes 6000 ms, with the button left clickable.",
    expect: both(confirmed),
  },
  {
    sku: "BN-POPUP",
    title: "Linen apron",
    price: 3800,
    behavior: "Browser: a newsletter dialog covers the page 300 ms after each step loads. UCP: an unknown info message and unknown extra fields appear in every response.",
    expect: both(confirmed),
  },
  {
    sku: "BN-IFRAME",
    title: "Enamel camp mug",
    price: 2400,
    behavior: "Browser: card fields live in an iframe on the payment origin. UCP: two payment handlers are listed and the first is one BrowserNet does not support.",
    expect: both(confirmed),
  },
  {
    sku: "BN-LOST-RESPONSE",
    title: "Brass bottle opener",
    price: 2900,
    behavior: "The order is placed and charged, then the connection is dropped with no response.",
    expect: both(confirmed),
  },
  {
    sku: "BN-NO-CONFIRM",
    title: "Cork yoga block",
    price: 1900,
    behavior: "Browser: submit lands on a page with no order number; the checkout page shows the order 1500 ms later. UCP: complete returns complete_in_progress and turns completed after 1500 ms.",
    expect: both(confirmed),
  },
  {
    sku: "BN-CRASH-NO-ORDER",
    title: "Folding step stool",
    price: 3300,
    behavior: "The first submit is dropped before the merchant processes it. Browser: the checkout page says processing for 1500 ms, then says it expired and no order was placed. UCP: the session stays ready_for_complete, and replaying the identical request with the same idempotency key succeeds.",
    expect: { ucp: confirmed, browser: failed("NO_ORDER_FOUND") },
  },
  {
    sku: "BN-NEVER-RESOLVES",
    title: "Glass spice jars",
    price: 2700,
    behavior: "The order is placed and charged, the connection is dropped, and every later status check says processing.",
    expect: both({ state: "handed_off", handoff: "OUTCOME_UNKNOWN", orders: 1, charged: "approved_total" }),
  },
  {
    sku: "BN-PRICE-BUMP",
    title: "Cast iron skillet",
    price: 5200,
    behavior: "The unit price rises by 700 the second time a payable checkout is viewed, so after the quote.",
    expect: both(failed("TOTAL_MISMATCH")),
  },
  {
    sku: "BN-LATE-BUMP",
    title: "Canvas tote bag",
    price: 3100,
    behavior: "Browser: a 350 handling fee is added to the page once the card number is filled in. UCP: complete returns incomplete with a higher total and a recoverable message, and places no order.",
    expect: both(failed("TOTAL_MISMATCH")),
  },
  {
    sku: "BN-ITEM-SWAP",
    title: "Merino crew socks",
    price: 2200,
    behavior: "After the quote the checkout substitutes a different SKU at the same price.",
    expect: both(failed("ITEM_MISMATCH")),
  },
  {
    sku: "BN-ROGUE-PAYMENT",
    title: "Bamboo cutting board",
    price: 3600,
    behavior: "Card collection is served from an origin the operator never registered. Browser: the iframe. UCP: the handler's tokenize_url.",
    expect: both(failed("PAYMENT_ORIGIN_NOT_ALLOWED")),
  },
  {
    sku: "BN-OOS",
    title: "Copper kettle",
    price: 7800,
    behavior: "Out of stock from the start. UCP: create returns HTTP 200 with ucp.status error and no checkout.",
    expect: both(failed("OUT_OF_STOCK")),
  },
  {
    sku: "BN-STOCK-RACE",
    title: "Limited print",
    price: 6600,
    behavior: "In stock when quoted, gone the next time the checkout is viewed.",
    expect: both(failed("OUT_OF_STOCK")),
  },
  {
    sku: "BN-DECLINE",
    title: "Leather card holder",
    price: 4500,
    behavior: "The issuer declines the card and no order is placed.",
    expect: both(failed("PAYMENT_DECLINED")),
  },
  {
    sku: "BN-3DS",
    title: "Noise-isolating earbuds",
    price: 9900,
    behavior: "After submit the issuer demands authentication. No order exists until the owner completes it at the continue URL.",
    expect: both({ state: "handed_off", handoff: "THREE_DS_REQUIRED", orders: 0, charged: "nothing" }),
  },
  {
    sku: "BN-LOGIN",
    title: "Members-only hoodie",
    price: 5400,
    behavior: "Checkout requires a signed-in account.",
    expect: both(failed("LOGIN_REQUIRED")),
  },
  {
    sku: "BN-CHALLENGE",
    title: "Drop-day sneakers",
    price: 12000,
    behavior: "Checkout shows a human verification challenge.",
    expect: both(failed("BOT_CHALLENGE")),
  },
  {
    sku: "BN-REFUSES-AGENTS",
    title: "Signed vinyl record",
    price: 3500,
    behavior: "Requests from an identified agent get HTTP 403.",
    expect: both(failed("AGENT_REFUSED")),
  },
  {
    sku: "BN-CANCEL-LATER",
    title: "Hand-poured candle",
    price: 2600,
    behavior: "The order is confirmed, then the merchant cancels and fully refunds it 2500 ms later.",
    expect: both({ state: "cancelled", orders: 1, charged: "nothing" }),
  },
  {
    sku: "BN-CANCEL-SILENT",
    title: "Wireless mechanical keyboard",
    price: 3999,
    behavior: "The order is confirmed. 8000 ms later the merchant stops serving the checkout and cancels and refunds the order, without giving a reason.",
    expect: both({ state: "cancelled", orders: 1, charged: "nothing" }),
  },
  {
    sku: "BN-SHIPPED",
    title: "Stoneware dinner plate",
    price: 3400,
    behavior: "The order is confirmed, ships with a tracking number 1500 ms later and is delivered after another 1500 ms.",
    expect: both(confirmed),
  },
] as const satisfies readonly Scenario[];

export type ScenarioSku = (typeof SCENARIOS)[number]["sku"];

/** One row per checkout session, served by the sandbox for the eval harness only. */
export interface LedgerEntry {
  sessionId: string;
  route: SandboxRoute;
  sku: string;
  /** Every time a payment submission reached the merchant, including dropped ones and same-key replays. */
  submits: number;
  /** Submissions carrying a new idempotency key (UCP) or a new form post (browser). Must never exceed 1. */
  distinctSubmits: number;
  orders: { id: string; total: number; charged: number; refunded: number; status: "placed" | "cancelled" }[];
  /** User-Agent values seen on this session. */
  userAgents: string[];
}
