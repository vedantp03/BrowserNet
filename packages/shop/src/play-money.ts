import type { Merchant, Order, RouteAdapter, RouteContext, RouteState } from "@browsernet/contracts";
import { z } from "zod";
import { findShopMerchant } from "./store-domain.ts";

/** Nobody can own this address. It stands where a store would be registered to receive a card, so that none is. */
const PLAY_ORIGIN = "https://play-money.invalid";

const PriceSchema = z.object({ total: z.number().int(), currency: z.string() });

/** Any Shopify store as a merchant where BrowserNet pays by itself, but only with play money. */
export function findPlayMerchant(id: string, currency: string): Merchant | null {
  const store = findShopMerchant(id, currency);
  return store && { ...store, mode: "test", payer: "browsernet", paymentOrigins: [PLAY_ORIGIN] };
}

/** The same for the same purchase, so that a restart does not lose it. */
function playOrder({ purchaseId, merchant }: RouteContext, routeState: RouteState): Order {
  const { total, currency } = PriceSchema.parse(routeState);
  return { id: `PLAY-MONEY-${purchaseId.slice(-6).toUpperCase()}`, permalinkUrl: merchant.origin, status: "placed", total, currency, refunded: 0 };
}

/**
 * A purchase at a real store in which only the payment is not real. The quote and the last look at the live
 * checkout are the store's. The payment page that comes out of it is dropped, so nobody can pay there by
 * mistake, and the store never gets an order.
 */
export function withPlayMoney(real: RouteAdapter): RouteAdapter {
  return {
    route: real.route,

    async quote(ctx) {
      const result = await real.quote(ctx);
      return result.kind === "quoted" ? { ...result, cautions: [{ code: "PLAY_MONEY" }, ...(result.cautions ?? [])] } : result;
    },

    async execute(ctx, quote, routeState, hooks) {
      let isPaid = false;
      const result = await real.execute(ctx, quote, routeState, {
        authorizePayment: () => Promise.reject(new Error("A real store must not ask for a card")),
        commitSubmit: () => Promise.reject(new Error("Nothing may be submitted to a real store")),
        async confirmHandoff(observed, terms) {
          const checkout = { ...observed, paymentOrigin: PLAY_ORIGIN };
          await hooks.authorizePayment(checkout, terms);
          await hooks.commitSubmit(checkout, routeState);
          isPaid = true;
        },
      });
      if (isPaid) return { kind: "confirmed", order: playOrder(ctx, routeState) };
      if (result.kind === "failed") return result;
      return { kind: "failed", failure: { code: "INTERNAL", message: "The store's checkout was not checked, so BrowserNet stopped. Nothing was bought." } };
    },

    inspect: (ctx, routeState) => Promise.resolve({ kind: "order", order: ctx.order ?? playOrder(ctx, routeState) }),
  };
}
