import type { FailureCode, HandoffReason, Purchase, PurchaseState, RouteKind, ServiceErrorCode } from "@browsernet/contracts";
import type { ApiProblem } from "./api.ts";
import type { ConfigProblem } from "./config.ts";

/**
 * Every state, failure and handoff an owner can meet, in plain words. Each map is a full Record of
 * its contract type, so adding a code to the contracts breaks the type-check until it has a sentence.
 */

export type Tone = "asks" | "working" | "done" | "stopped" | "attention";

export interface StateCopy {
  label: string;
  sentence: string;
  tone: Tone;
}

/** In place of "confirmed", for what only BrowserNet knows about. */
export const PLAYED = "Done with play money";

export const STATE_COPY: Readonly<Record<PurchaseState, StateCopy>> = {
  draft: {
    label: "Getting a quote",
    sentence: "BrowserNet is asking the merchant for the exact price. Nothing can be paid yet.",
    tone: "working",
  },
  on_hold: {
    label: "Needs you",
    sentence: "The store needs to know where to send this before it can name a price. BrowserNet takes that from your Shop account.",
    tone: "attention",
  },
  quoted: {
    label: "Checking the quote",
    sentence: "The merchant gave a price, and BrowserNet is checking it against your limits.",
    tone: "working",
  },
  awaiting_approval: {
    label: "Waiting for your approval",
    sentence: "Nothing is paid unless you approve this exact total.",
    tone: "asks",
  },
  approved: {
    label: "Approved",
    sentence: "You approved this total. BrowserNet is getting a card for it. No payment has been submitted yet.",
    tone: "working",
  },
  paying: {
    label: "At the checkout",
    sentence: "BrowserNet is comparing the live checkout with what you approved. No payment has been submitted yet.",
    tone: "working",
  },
  submitted: {
    label: "Payment submitted",
    sentence: "BrowserNet submitted the payment and is waiting for the merchant to confirm the order. It will not pay a second time.",
    tone: "working",
  },
  confirmed: {
    label: "Order confirmed",
    sentence: "The merchant confirmed the order. BrowserNet keeps asking about it for 30 days, because merchants sometimes cancel later.",
    tone: "done",
  },
  cancelled: {
    label: "Order cancelled",
    sentence: "An order was placed, and the merchant then cancelled it.",
    tone: "stopped",
  },
  handed_off: {
    label: "Needs you",
    sentence: "BrowserNet has stopped, and the next step is yours.",
    tone: "attention",
  },
  failed: {
    label: "Not bought",
    sentence: "BrowserNet stopped this purchase, and no order was placed.",
    tone: "stopped",
  },
  abandoned: {
    label: "Called off",
    sentence: "This purchase was called off before it was completed.",
    tone: "stopped",
  },
};

/** Where the owner pays, BrowserNet never does, so it must not say that it will. */
const OWNER_PAYS: Partial<Record<PurchaseState, string>> = {
  awaiting_approval: "Approving does not pay. BrowserNet checks the store's live checkout first, and then you pay on the store's own page.",
  approved: "You approved this total. BrowserNet is checking the store's live checkout before it sends you there to pay.",
  paying: "BrowserNet is comparing the store's live checkout with what you approved. Nothing has been paid.",
  confirmed: "The store has your order. While your Shop account is connected, BrowserNet keeps asking about it for 30 days, because stores sometimes cancel later.",
};

export function stateSentence({ state, payer, payableSince = null }: Pick<Purchase, "state" | "payer"> & Partial<Pick<Purchase, "payableSince">>): string {
  if (state === "abandoned" && payableSince !== null) return "This purchase was closed, and BrowserNet knows of no order for it.";
  return (payer === "owner" && OWNER_PAYS[state]) || STATE_COPY[state].sentence;
}

export interface OutcomeCopy {
  title: string;
  sentence: string;
  next: string;
}

export const FAILURE_COPY: Readonly<Record<FailureCode, OutcomeCopy>> = {
  TOTAL_MISMATCH: {
    title: "The total changed at the checkout",
    sentence: "The merchant's checkout showed a different total from the one you were quoted, so BrowserNet stopped.",
    next: "If you would accept the new total, have the agent request it again. You will see a new quote first.",
  },
  TERMS_CHANGED: {
    title: "The terms changed at the checkout",
    sentence: "The total was the same, but the store changed something else that you had approved, such as the delivery, the address or a condition of sale. BrowserNet stopped before anything was paid.",
    next: "If you still want the item, have the agent request it again. You will see the new terms before you approve.",
  },
  ITEM_MISMATCH: {
    title: "The items changed at the checkout",
    sentence: "The merchant's checkout listed different items or quantities from the ones requested, so BrowserNet stopped.",
    next: "Look at the item on the merchant's site before you have the agent request it again.",
  },
  OVER_CAP: {
    title: "Over a spending limit",
    sentence: "The total is above a limit: yours for one purchase or for 24 hours, or the most the agent said it should cost.",
    next: "If the 24-hour limit is used up, wait until it frees up. If the agent set its own limit too low, have it request the item again.",
  },
  MERCHANT_NOT_ALLOWED: {
    title: "This merchant is not on your list",
    sentence: "BrowserNet only buys from merchants that you have allowed.",
    next: "If you trust this merchant, add it to the allowed merchants in BrowserNet's configuration.",
  },
  STORE_NOT_TRUSTED: {
    title: "BrowserNet does not trust this store",
    sentence: "BrowserNet looks at every store before you can buy there, and this one did not pass.",
    next: "Have the agent look for the item at another store.",
  },
  PAYMENT_ORIGIN_NOT_ALLOWED: {
    title: "The card form was on an unknown site",
    sentence: "The checkout wanted card details sent to a site that is not registered for this merchant, so BrowserNet stopped.",
    next: "Do not type a card there yourself unless the merchant confirms that the site is theirs.",
  },
  AGENT_REFUSED: {
    title: "The merchant does not accept agents",
    sentence: "BrowserNet always says that it is a shopping agent, and this merchant refused it.",
    next: "You can buy the item yourself on the merchant's site.",
  },
  ACCOUNT_NOT_READY: {
    title: "Your Shop account is not ready",
    sentence: "The store needs to know where to send the item, and BrowserNet takes that from your Shop account.",
    next: "Open Connections to see what is missing. Then have the agent request the item again.",
  },
  LOGIN_REQUIRED: {
    title: "The merchant wants an account",
    sentence: "This checkout needs a signed-in account, and BrowserNet does not sign in for you.",
    next: "Sign in on the merchant's site and buy the item yourself.",
  },
  BOT_CHALLENGE: {
    title: "The merchant asked for a human",
    sentence: "The checkout showed a test that only a person should answer, and BrowserNet does not try to pass those.",
    next: "You can buy the item yourself on the merchant's site.",
  },
  OUT_OF_STOCK: {
    title: "Out of stock",
    sentence: "The merchant says that this item is not available.",
    next: "Try again later, or have the agent look for another item.",
  },
  PAYMENT_DECLINED: {
    title: "The card was declined",
    sentence: "The card issuer turned the payment down, and no order was placed.",
    next: "Look in your wallet for the reason before you have the agent request it again.",
  },
  QUOTE_EXPIRED: {
    title: "The quote expired",
    sentence: "A quote is only good for a short time, and this one ran out before it was used.",
    next: "Have the agent request the item again to get a new price.",
  },
  APPROVAL_EXPIRED: {
    title: "Your approval expired",
    sentence: "An approval is only good for a short time, and this one ran out before BrowserNet could pay.",
    next: "Have the agent request the item again, then approve the new quote.",
  },
  WALLET_DENIED: {
    title: "Your wallet refused the payment",
    sentence: "The payment was turned down in your wallet, so BrowserNet had no card to pay with.",
    next: "If that was a mistake, have the agent request the item again.",
  },
  WALLET_UNAVAILABLE: {
    title: "Your wallet did not respond",
    sentence: "BrowserNet could not get a card from your wallet, so it could not pay.",
    next: "Check that the wallet is set up and running, then have the agent request the item again.",
  },
  CHECKOUT_TIMEOUT: {
    title: "The checkout took too long",
    sentence: "The merchant's checkout did not finish in time, so BrowserNet stopped.",
    next: "The merchant's site may be slow right now. Have the agent request the item again later.",
  },
  CHECKOUT_INTERRUPTED: {
    title: "BrowserNet was interrupted",
    sentence: "BrowserNet restarted while it was at the checkout, before it submitted a payment.",
    next: "Have the agent request the item again.",
  },
  CHECKOUT_UI_CHANGED: {
    title: "The checkout page has changed",
    sentence: "The merchant's checkout no longer looks the way BrowserNet expects, and it does not guess with your money.",
    next: "You can buy the item yourself on the merchant's site. BrowserNet needs an update for this shop.",
  },
  MERCHANT_ERROR: {
    title: "The merchant reported an error",
    sentence: "The merchant's own system could not complete this purchase.",
    next: "Have the agent request the item again later.",
  },
  PROTOCOL_ERROR: {
    title: "The merchant's reply was not usable",
    sentence: "The merchant's system answered in a way that BrowserNet could not rely on, so it stopped.",
    next: "Have the agent request the item again later. If it keeps happening, the merchant has to fix it.",
  },
  NO_ORDER_FOUND: {
    title: "No order was placed",
    sentence: "BrowserNet submitted the payment, and the merchant then confirmed that no order exists.",
    next: "Look for a pending charge in your wallet before you have the agent request it again.",
  },
  INTERNAL: {
    title: "BrowserNet had a problem",
    sentence: "Something went wrong inside BrowserNet itself, so it stopped.",
    next: "Look at BrowserNet's log for the cause before you have the agent request the item again.",
  },
};

export const HANDOFF_COPY: Readonly<Record<HandoffReason, OutcomeCopy>> = {
  OWNER_PAYMENT: {
    title: "Ready for you to pay",
    sentence: "The store's live checkout matches what you approved. BrowserNet has not seen an order yet.",
    next: "Pay on the store's own page. BrowserNet notices the order by itself.",
  },
  CHECKOUT_OVER: {
    title: "Did you pay for this?",
    sentence: "The store's payment page is gone, and BrowserNet has not found an order. It does not know whether you paid before that.",
    next: "You need to do nothing. An order can take a while to show up, and this page changes when it does. Do not buy the item again.",
  },
  THREE_DS_REQUIRED: {
    title: "Your bank wants you to confirm the payment",
    sentence: "The card issuer asked for a check that only you can complete. There is no order until you finish it.",
    next: "Finish the check on the merchant's page. Then come back here and refresh.",
  },
  BUYER_INPUT_REQUIRED: {
    title: "The merchant needs something from you",
    sentence: "The checkout asked for something that BrowserNet cannot answer for you.",
    next: "Finish the checkout on the merchant's page. Then come back here and refresh.",
  },
  OUTCOME_UNKNOWN: {
    title: "Payment may have gone through",
    sentence:
      "BrowserNet submitted the payment once, and the merchant never said clearly whether the order was placed. BrowserNet will not retry the payment.",
    next: "Check with the merchant first: look for an order email, or ask their support. Do not buy this again until you know.",
  },
};

export const ROUTE_COPY: Readonly<Record<RouteKind, string>> = {
  ucp: "Through the merchant's checkout service (UCP)",
  browser: "Through the merchant's website",
  shop: "Through Shop",
};

/** Shown beside the buttons when the API turns a decision down. */
export const DECISION_ERROR_COPY: Readonly<Record<ServiceErrorCode, string>> = {
  NOT_FOUND: "BrowserNet no longer has this purchase. Nothing was approved.",
  FORBIDDEN: "BrowserNet did not accept this console as the owner. Nothing was approved.",
  INVALID_REQUEST: "BrowserNet could not read this decision. Nothing was approved. Reload the page and try again.",
  IDEMPOTENCY_CONFLICT: "BrowserNet already has a different request under this name. Nothing was approved.",
  QUOTE_CHANGED: "The quote changed after this page showed it. Nothing was approved.",
  WRONG_STATE: "This purchase has already moved on, so this decision was not applied. Its current state is shown on this page.",
  TOO_MANY_WAITING: "Too many purchases are waiting for a decision. Nothing was approved.",
  TOO_MANY_REQUESTS: "Too many purchases were requested in the last hour. Nothing was approved.",
};

export interface ProblemCopy {
  title: string;
  sentence: string;
  steps: readonly string[];
}

export type Problem = ConfigProblem | ApiProblem | { kind: "locked" };

export function describeProblem(problem: Problem): ProblemCopy {
  switch (problem.kind) {
    case "locked":
      return {
        title: "The console needs its password",
        sentence: "It keeps other programs on this computer from approving purchases in your name.",
        steps: ["Reload this page, and enter the name and the password from the window where you started BrowserNet."],
      };
    case "signed_out":
      return {
        title: "You are not signed in",
        sentence: "Your purchases are only shown to you.",
        steps: ["Reload this page to sign in with your phone."],
      };
    case "token_missing":
      return {
        title: "The console has no owner token",
        sentence: "Without it, BrowserNet cannot tell that you are the owner, so nothing can be shown or approved.",
        steps: [
          "Start the BrowserNet API. It writes the token to .data/credentials.json in the project folder.",
          "Or set BROWSERNET_OWNER_TOKEN, and BROWSERNET_API_URL if the API is not at http://localhost:4100, then restart the console.",
        ],
      };
    case "credentials_unreadable":
      return {
        title: "The credentials file could not be read",
        sentence: "The file .data/credentials.json exists, but it does not hold a usable owner token.",
        steps: ["Restart the BrowserNet API so that it writes the file again."],
      };
    case "api_url_invalid":
      return {
        title: "The API address is not usable",
        sentence: "The console only sends your owner token over HTTPS or to this computer.",
        steps: ["Set BROWSERNET_API_URL to an address such as http://localhost:4100, without a path, then restart the console."],
      };
    case "unreachable":
      return {
        title: "BrowserNet's API is not answering",
        sentence: "The console cannot show or approve anything until it is back. Purchases already under way are not affected by this page.",
        steps: ["Try again in a minute.", "If you run BrowserNet yourself, check that its API is running, by default at http://localhost:4100."],
      };
    case "unauthorized":
      return {
        title: "The API did not accept the owner token",
        sentence: "The console's token does not match the one that the API is using.",
        steps: [
          "If BROWSERNET_OWNER_TOKEN is set, check it, or remove it to use .data/credentials.json.",
          "If the API was started somewhere else, set BROWSERNET_API_URL to its address.",
        ],
      };
    case "service":
      return {
        title: "The API turned the request down",
        sentence: `It gave the reason ${problem.code}.`,
        steps: ["Go back to your purchases and try again."],
      };
    case "unexpected":
      return {
        title: "The API gave an answer this console does not know",
        sentence: `It replied with status ${problem.status}. To be safe, nothing from that reply is shown.`,
        steps: ["Check that the console and the API are the same version.", "Look at the API's log for the cause."],
      };
  }
}
