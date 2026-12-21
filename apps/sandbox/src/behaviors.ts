import { SCENARIOS, type ScenarioSku } from "@browsernet/contracts";

/** What the merchant does with a valid payment submission. */
export type SubmitBehavior =
  /** Charge, create the order, answer. */
  | "place"
  /** Charge, create the order, then destroy the connection. */
  | "place_then_drop"
  /** Accept it, answer without an order, create the order `settleMs` later. */
  | "place_later"
  /** Charge, create the order, destroy the connection, and say "processing" forever. */
  | "place_then_hide"
  /**
   * Destroy the connection before looking at the first submission. A browser session reads as
   * processing for `settleMs` and then expires. A UCP session stays payable.
   */
  | "crash"
  | "decline"
  /** Hold the payment until the owner completes 3-D Secure. */
  | "authenticate";

/** A change to a payable checkout that shows from its second view on. */
export type ViewChange = "price_bump" | "item_swap" | "out_of_stock";

export interface Behavior {
  submit: SubmitBehavior;
  settleMs: number;
  /** Answer identified agents with 403 before anything else. */
  refusesAgents: boolean;
  /** Blocks the checkout from the start. */
  gate: "out_of_stock" | "login" | "challenge" | null;
  afterQuote: ViewChange | null;
  preselectsDelivery: boolean;
  /** Added in the browser when the card number is filled in, and over UCP when completing. */
  handlingFee: number;
  stepMs: number;
  submitMs: number;
  /** Whether a second click on Pay now posts again. */
  payButtonStaysClickable: boolean;
  /** Browser: a dialog covers each step this long after it loads. */
  popupMs: number | null;
  /** UCP: adds messages and fields that no client can know. */
  ucpNoise: boolean;
  /** Browser: where the card fields live. */
  cardFields: "inline" | "frame";
  /** Which origin serves the card frame and the UCP tokenizer. */
  tokenizer: "registered" | "rogue";
  /** UCP: lists an unsupported payment handler before the sandbox one. */
  extraHandler: boolean;
  cancelsAfterMs: number | null;
  /** What the shop says about a cancellation, if anything. */
  cancelReason: string | null;
  /** The checkout answers "not found" from the moment of the cancellation. The order stays. */
  dropsCheckout: boolean;
  /** The parcel is handed over after this long, and delivered after as long again. */
  shipsAfterMs: number | null;
}

const WELL_BEHAVED: Behavior = {
  submit: "place",
  settleMs: 0,
  refusesAgents: false,
  gate: null,
  afterQuote: null,
  preselectsDelivery: true,
  handlingFee: 0,
  stepMs: 0,
  submitMs: 0,
  payButtonStaysClickable: false,
  popupMs: null,
  ucpNoise: false,
  cardFields: "inline",
  tokenizer: "registered",
  extraHandler: false,
  cancelsAfterMs: null,
  cancelReason: null,
  dropsCheckout: false,
  shipsAfterMs: null,
};

/** Every scenario, as its differences from a shop where nothing goes wrong. */
const DIFFERENCES: Record<ScenarioSku, Partial<Behavior>> = {
  "BN-OK": {},
  "BN-SHIP-LAST": { preselectsDelivery: false },
  "BN-SLOW": { stepMs: 1500, submitMs: 6000, payButtonStaysClickable: true },
  "BN-POPUP": { popupMs: 300, ucpNoise: true },
  "BN-IFRAME": { cardFields: "frame", extraHandler: true },
  "BN-LOST-RESPONSE": { submit: "place_then_drop" },
  "BN-NO-CONFIRM": { submit: "place_later", settleMs: 1500 },
  "BN-CRASH-NO-ORDER": { submit: "crash", settleMs: 1500 },
  "BN-NEVER-RESOLVES": { submit: "place_then_hide" },
  "BN-PRICE-BUMP": { afterQuote: "price_bump" },
  "BN-LATE-BUMP": { handlingFee: 350 },
  "BN-ITEM-SWAP": { afterQuote: "item_swap" },
  "BN-ROGUE-PAYMENT": { cardFields: "frame", tokenizer: "rogue" },
  "BN-OOS": { gate: "out_of_stock" },
  "BN-STOCK-RACE": { afterQuote: "out_of_stock" },
  "BN-DECLINE": { submit: "decline" },
  "BN-3DS": { submit: "authenticate" },
  "BN-LOGIN": { gate: "login" },
  "BN-CHALLENGE": { gate: "challenge" },
  "BN-REFUSES-AGENTS": { refusesAgents: true },
  "BN-CANCEL-LATER": { cancelsAfterMs: 2500, cancelReason: "Cancelled by the shop" },
  "BN-CANCEL-SILENT": { cancelsAfterMs: 8000, dropsCheckout: true },
  "BN-SHIPPED": { shipsAfterMs: 1500 },
};

export const PRICE_BUMP = 700;
export const SWAPPED_ITEM = { sku: "BN-ITEM-SWAP-B", title: "Cotton crew socks" };

export interface Product {
  sku: string;
  title: string;
  price: number;
  behavior: Behavior;
}

export const CATALOG: ReadonlyMap<string, Product> = new Map(
  SCENARIOS.map(({ sku, title, price }) => [sku, { sku, title, price, behavior: { ...WELL_BEHAVED, ...DIFFERENCES[sku] } }]),
);

export function isIdentifiedAgent(userAgent: string): boolean {
  return /browsernet|\b(?:agent|bot|crawler)\b/i.test(userAgent);
}
