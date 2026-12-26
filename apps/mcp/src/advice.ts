import { type FailureCode, type HandoffReason, isPlayMoney, type Purchase } from "@browsernet/contracts";

export interface Advice {
  meaning: string;
  nextStep: string;
}

const NEW_REQUEST = "A new request gets a new quote and needs a new approval.";

/**
 * `failed` always means that no order exists: either nothing was submitted, or the merchant said so
 * conclusively. An unknown outcome is never `failed`; it is the OUTCOME_UNKNOWN handoff below.
 */
export const FAILURE_ADVICE: Record<FailureCode, Advice> = {
  TOTAL_MISMATCH: {
    meaning: "The merchant changed the total after the owner approved it, so BrowserNet stopped.",
    nextStep: `Tell the owner the approved and the new total. If they still want the item, request it again with a max_total that covers the new price. ${NEW_REQUEST}`,
  },
  TERMS_CHANGED: {
    meaning: "The store changed something other than the total after the owner approved it, such as the delivery or a condition of sale, so BrowserNet stopped.",
    nextStep: `Tell the owner. If they still want the item, request it again: they will see the new terms before they approve. ${NEW_REQUEST}`,
  },
  ITEM_MISMATCH: {
    meaning: "The checkout held a different item than the one approved, so BrowserNet stopped.",
    nextStep: "Tell the owner that the merchant substituted the item. Look for the item at another merchant, or ask the owner whether something else would do.",
  },
  OVER_CAP: {
    meaning: "The total is above your max_total or above a spending cap the owner set.",
    nextStep: "Tell the owner the total and the limit. Look for a cheaper option, or ask the owner to raise the limit. Do not split the purchase to get under a cap.",
  },
  MERCHANT_NOT_ALLOWED: {
    meaning: "The owner has not allowed this merchant.",
    nextStep: "Look for the item at another store with search_products, or ask the owner to allow this one.",
  },
  STORE_NOT_TRUSTED: {
    meaning: "BrowserNet looks at every store itself, and does not trust this one. A store needs a web address that was registered at least two years ago, and enough good ratings of its own.",
    nextStep: "Look for the item at another store with search_products, which only shows stores that BrowserNet trusts. Nobody can allow this one, so do not ask the owner to, and do not send them there.",
  },
  PAYMENT_ORIGIN_NOT_ALLOWED: {
    meaning: "The checkout tried to collect the card at an address that is not registered for this merchant, so BrowserNet stopped.",
    nextStep: "Tell the owner. Do not request from this merchant again until the operator has checked it, and never enter payment details there yourself.",
  },
  AGENT_REFUSED: {
    meaning: "The merchant does not serve shopping agents.",
    nextStep: "Respect that. Use another merchant, or tell the owner that they would have to buy this item themselves.",
  },
  ACCOUNT_NOT_READY: {
    meaning: "The owner's Shop account was not ready in time, so there is no price.",
    nextStep: "Tell the owner. Under Connections in the BrowserNet console they can see what is missing. Do not ask them for the address or a password yourself. Request the item again if they still want it.",
  },
  LOGIN_REQUIRED: {
    meaning: "The merchant only sells this item to signed-in customers.",
    nextStep: "Use another merchant, or tell the owner that they would have to buy this item themselves. Do not ask for their password.",
  },
  BOT_CHALLENGE: {
    meaning: "The merchant asked for proof that a human is shopping, and BrowserNet does not solve those challenges.",
    nextStep: "Use another merchant, or tell the owner that they would have to buy this item themselves. Do not try to get around the challenge.",
  },
  OUT_OF_STOCK: {
    meaning: "The item is out of stock.",
    nextStep: "Tell the owner. Offer an alternative or another merchant.",
  },
  PAYMENT_DECLINED: {
    meaning: "The card was declined and no order was placed.",
    nextStep: `Tell the owner, who may need to check their payment method. Request the item again only after they say so. ${NEW_REQUEST}`,
  },
  QUOTE_EXPIRED: {
    meaning: "The quote expired before the purchase could go ahead.",
    nextStep: `Ask the owner whether they still want the item, and request it again if they do. ${NEW_REQUEST}`,
  },
  APPROVAL_EXPIRED: {
    meaning: "The owner's approval expired before payment.",
    nextStep: `Ask the owner whether they still want the item, and request it again if they do. ${NEW_REQUEST}`,
  },
  WALLET_DENIED: {
    meaning: "The spend was refused in the owner's wallet.",
    nextStep: "Treat this as the owner saying no. Do not request the item again unless they ask you to.",
  },
  WALLET_UNAVAILABLE: {
    meaning: "The owner's wallet could not provide a card.",
    nextStep: "Tell the owner that their wallet needs attention. Request the item again only once they say it is fixed.",
  },
  CHECKOUT_TIMEOUT: {
    meaning: "The merchant's checkout took too long, so BrowserNet stopped.",
    nextStep: `Tell the owner. If they still want the item, request it again later. ${NEW_REQUEST}`,
  },
  CHECKOUT_INTERRUPTED: {
    meaning: "BrowserNet was restarted during checkout, before payment was submitted.",
    nextStep: `Ask the owner whether they still want the item, and request it again if they do. ${NEW_REQUEST}`,
  },
  CHECKOUT_UI_CHANGED: {
    meaning: "BrowserNet could not read the merchant's checkout with certainty, so it stopped rather than guess.",
    nextStep: "Use another merchant, or tell the owner that they would have to buy this item themselves. The same request is likely to fail again.",
  },
  MERCHANT_ERROR: {
    meaning: "The merchant reported an error.",
    nextStep: "Tell the owner. Use another merchant, or ask the owner whether to request the item again later.",
  },
  PROTOCOL_ERROR: {
    meaning: "The merchant's checkout service gave an answer that BrowserNet does not accept.",
    nextStep: "Use another merchant, or tell the owner. The same request is likely to fail again.",
  },
  NO_ORDER_FOUND: {
    meaning: "Payment was submitted, and the merchant then stated that no order was placed.",
    nextStep: `Tell the owner exactly that, and let them decide. Request the item again only if they ask for it. ${NEW_REQUEST}`,
  },
  INTERNAL: {
    meaning: "Something went wrong inside BrowserNet.",
    nextStep: "Tell the owner, who can read the audit log of this purchase. Do not request the item again until they have looked at it.",
  },
};

export const HANDOFF_ADVICE: Record<HandoffReason, Advice> = {
  OWNER_PAYMENT: {
    meaning: "The owner approved the total and the store's checkout is ready, but nothing has been paid yet. Only the owner can pay, on the store's own page.",
    nextStep:
      "Tell the owner to pay on the store's page. They find the link in the BrowserNet console, and in their text messages if they have connected their phone. You do not get it. Never say that the item was bought until the state is confirmed. Do not request the item again: this purchase can still complete. BrowserNet notices the order by itself; call get_purchase when the owner says that they have paid.",
  },
  CHECKOUT_OVER: {
    meaning: "The store's payment page is gone, and BrowserNet does not know whether the owner paid before that. An order can take a while to show up.",
    nextStep:
      "Ask the owner whether they paid, and tell them to open this purchase in the BrowserNet console, where they can say which order it was. Do not request the item again unless the owner says that they did not pay and still want it, because they could pay twice.",
  },
  THREE_DS_REQUIRED: {
    meaning: "The card issuer wants the owner to confirm the payment in person.",
    nextStep:
      "Give the owner the continue_url from the merchant data and ask them to finish there. Do not open it yourself. Do not request the item again: this purchase can still complete. Watch it with wait_for_purchase.",
  },
  BUYER_INPUT_REQUIRED: {
    meaning: "The merchant wants the owner to finish the purchase on its own site.",
    nextStep:
      "Give the owner the continue_url from the merchant data and ask them to finish there. Do not request the item again: this purchase can still complete. Watch it with wait_for_purchase.",
  },
  OUTCOME_UNKNOWN: {
    meaning: "Payment was submitted, and the merchant never said clearly whether an order exists. The owner may have been charged.",
    nextStep:
      "Do not request this item again, here or at another merchant, because the owner could pay twice. Tell the owner to check with the merchant and their card statement. BrowserNet keeps checking; get_purchase shows any news.",
  },
};

function failedAdvice(purchase: Purchase): Advice {
  const known = purchase.failure === null ? FAILURE_ADVICE.INTERNAL : FAILURE_ADVICE[purchase.failure.code];
  const payment = purchase.submittedAt === null ? "No payment was submitted." : "The merchant has confirmed that no order exists.";
  return { meaning: `${known.meaning} ${payment}`, nextStep: known.nextStep };
}

const ASK_AGAIN =
  "Merchants can cancel an order days after confirming it. When the owner asks about it later, call get_purchase again and answer with what it says then, and with the time in order_checked_at.";

/** A confirmed order is not a sent one. Only the merchant's own word about the parcel may be repeated as such. */
function confirmedAdvice({ order }: Purchase): Advice {
  switch (order?.shipment?.status) {
    case undefined:
      return {
        meaning: "The merchant confirmed the order. It has not said that anything was sent.",
        nextStep: `Tell the owner. get_receipt has the details. Do not say that the item is on its way. ${ASK_AGAIN}`,
      };
    case "shipped":
      return {
        meaning: "The merchant confirmed the order and says that it was sent.",
        nextStep: `Tell the owner, with the tracking details from the merchant data if there are any. Say when it arrives only if delivery_estimate does. Otherwise the tracking page may know. ${ASK_AGAIN}`,
      };
    case "delayed":
      return {
        meaning: "The merchant says that the order was sent and is delayed.",
        nextStep: `Tell the owner. Say when it arrives only if delivery_estimate does. Otherwise the tracking page may know. ${ASK_AGAIN}`,
      };
    case "out_for_delivery":
      return {
        meaning: "The merchant says that the order is out for delivery.",
        nextStep: `Tell the owner. ${ASK_AGAIN}`,
      };
    case "delivered":
      return {
        meaning: "The merchant says that the order was delivered.",
        nextStep: "Tell the owner. If they did not receive it, they should contact the merchant. Do not request the item again unless they ask for it.",
      };
    case "problem":
      return {
        meaning: "The merchant reports a problem with the delivery.",
        nextStep: "Tell the owner now, and suggest that they contact the merchant. Do not request the item again unless they ask for it, because this order still exists.",
      };
  }
}

export function adviceFor(purchase: Purchase): Advice {
  switch (purchase.state) {
    case "draft":
    case "quoted":
      return {
        meaning: "BrowserNet is getting a live quote from the merchant. Nothing has been bought.",
        nextStep: "Call wait_for_purchase to find out when the quote is ready. After that the owner has to approve the exact total.",
      };
    case "on_hold":
      return {
        meaning: "The store cannot name a price before the owner has seen to their Shop account. Nothing has been bought, and this purchase has not failed.",
        nextStep:
          "Tell the owner that you need their Shop account for the price. BrowserNet asks them for it: with a link in their text messages if they have connected their phone, and under Connections in the BrowserNet console. The purchase goes on by itself after that, so do not request it again. Never ask for their address or a password yourself. If they want something else instead, call cancel_purchase for this one first.",
      };
    case "awaiting_approval":
      return {
        meaning: "The quote is ready. Nothing is bought unless the owner approves this exact total.",
        nextStep:
          "Tell the owner that the purchase is waiting for their approval. They can give it in the BrowserNet console, or by text message if they have connected their phone. You cannot approve it yourself. Then call wait_for_purchase to watch for the decision.",
      };
    case "approved":
      return purchase.walletApprovalUrl === null
        ? {
            meaning: "The owner approved the total, and BrowserNet is arranging the payment.",
            nextStep: "Call wait_for_purchase to watch it.",
          }
        : {
            meaning: "The owner approved the total, and now has to approve the spend in their wallet as well.",
            nextStep: "Give the owner the wallet_approval_url. Then call wait_for_purchase to watch it.",
          };
    case "paying":
      return {
        meaning: "BrowserNet is going through the checkout. It can no longer be cancelled.",
        nextStep: "Call wait_for_purchase to watch it. Do not buy the item anywhere else in the meantime.",
      };
    case "submitted":
      return {
        meaning: "Payment was submitted once, and BrowserNet is finding out from the merchant what happened. The outcome is not known yet.",
        nextStep: "Call wait_for_purchase to watch it. Do not request the item again or buy it anywhere else, because the owner could pay twice.",
      };
    case "confirmed":
      if (isPlayMoney(purchase)) {
        return {
          meaning: "The owner said yes and the store's checkout was ready to pay, but this was play money. The store has no order, and nothing will be delivered.",
          nextStep: "Tell the owner that it worked with play money and that nothing was really bought. There is no order to track.",
        };
      }
      return confirmedAdvice(purchase);
    case "cancelled":
      return {
        meaning: `The order was placed, and the merchant cancelled it afterwards. ${
          purchase.order?.cancelReason === undefined ? "It gave no reason." : "Its reason is cancel_reason in the merchant data."
        }`,
        nextStep:
          "Tell the owner right away that the item is not coming, and how much has been refunded. Repeat the merchant's reason if there is one, and do not guess at one if there is not. Request the item again only if they ask for it.",
      };
    case "abandoned":
      return purchase.submittedAt === null && purchase.payableSince === null
        ? {
            meaning: "The purchase was declined or called off before any payment was submitted.",
            nextStep: "Nothing more happens with it. Do not request the item again unless the owner asks for it.",
          }
        : {
            meaning: "The purchase was closed after it had been handed to the owner. BrowserNet knows of no order for it.",
            nextStep: "Ask the owner how it ended. Do not request the item again unless they ask for it, because they may already have paid.",
          };
    case "handed_off":
      return HANDOFF_ADVICE[purchase.handoff?.reason ?? "OUTCOME_UNKNOWN"];
    case "failed":
      return failedAdvice(purchase);
  }
}
