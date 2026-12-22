import { randomUUID } from "node:crypto";
import { type Caution, CheckoutHalt, type Failure, type InspectResult, type Order, type OrderCandidate, type QuoteResult, type RouteAdapter, type RouteContext } from "@browsernet/contracts";
import { z } from "zod";
import { conditionOf, ProductAnswerSchema } from "./catalog.ts";
import { addressKey, amountPaid, asksMore, CheckoutSchema, deliversElsewhere, nextUpdate, observe, obstacle, paymentPage, reviewOf, UnreadableCheckout, type Checkout, type Destination } from "./checkout.ts";
import { ShopError, type ShopClient } from "./client.ts";
import { isFromStore, OrderSearchSchema, placedSince, toOrder, type OrderRecord } from "./orders.ts";
import { siteHost } from "./store-domain.ts";
import { plain, webUrl } from "./text.ts";

/** What the route needs from the owner's Shop account. */
export interface DeliveryAccount {
  /** Undefined when the owner is not signed in. */
  /** Undefined when nobody is signed in. Throws ShopError when Shop cannot say. */
  token(): Promise<string | undefined>;
  /** Shop no longer accepts this token. */
  rejected(token: string): Promise<void>;
  /** Where orders go, or why that is not known. */
  delivery(signal: AbortSignal): Promise<{ destination: Destination } | Failure>;
}

/** What it takes to find the checkout and its order again after a restart. The ID holds the checkout's key. */
const StateSchema = z.object({
  checkoutId: z.string(),
  shop: z.string(),
  site: z.string().nullable(),
  storeName: z.string(),
  title: z.string(),
  quantity: z.number().int(),
  total: z.number().int(),
  currency: z.string(),
  /** The approved address, as `addressKey` writes it. */
  deliverTo: z.string(),
  openedAt: z.string(),
});
type State = z.infer<typeof StateSchema>;

const MAX_UPDATES = 4;
/** Shop asks not to poll order searches. The first few cover an owner who pays right away. */
const EAGER_SEARCHES = 5;
const EAGER_SEARCH_GAP_MS = 60_000;
const SEARCH_GAP_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

interface Item {
  /** What the store calls itself. */
  name: string;
  site: string | null;
  productUrl: string | null;
  secondhand: boolean;
}

const failed = (failure: Failure): QuoteResult & { kind: "failed" } => ({ kind: "failed", failure });

/** What a failed call means for the purchase, before anything could have been paid. */
function toFailure(error: unknown): Failure {
  if (error instanceof UnreadableCheckout) return { code: "PROTOCOL_ERROR", message: error.message };
  if (!(error instanceof ShopError)) throw error;
  if (error.kind === "unauthorized") return { code: "ACCOUNT_NOT_READY", message: "Your Shop sign-in has ended. Connect Shop again in the BrowserNet console." };
  if (error.kind === "rate_limited") return { code: "MERCHANT_ERROR", message: "Shop is limiting how many checkouts BrowserNet may open. Try again in a few minutes." };
  if (error.kind === "unavailable") return { code: "MERCHANT_ERROR", message: "The store's checkout did not answer. Nothing was charged." };
  const said = error.messages.map(({ content }) => plain(content ?? "", 300)).find((text) => text !== "");
  const details = said === undefined ? {} : { observed: said };
  if (error.has("checkout_not_found")) return { code: "QUOTE_EXPIRED", message: "The store no longer has this checkout." };
  if (error.has("discovery_failed")) return { code: "MERCHANT_ERROR", message: "This store cannot be reached through Shop.", ...details };
  if (error.has("invalid") || error.has("not_found")) return { code: "OUT_OF_STOCK", message: "The store does not sell this item any more.", ...details };
  return { code: "MERCHANT_ERROR", message: "The store refused the checkout.", ...details };
}

export function createShopRoute({ client, account, country, clock = Date.now }: { client: ShopClient; account: DeliveryAccount; country: string; clock?: () => number }): RouteAdapter {
  const searches = new Map<string, { count: number; last: number }>();

  /** For calls that can do without a sign-in, also while it cannot be renewed. */
  const tokenIfAny = (): Promise<string | undefined> =>
    account.token().catch((error: unknown) => {
      if (error instanceof ShopError) return undefined;
      throw error;
    });

  /** Signed in when possible. A checkout can also be read with nothing but its own key. */
  async function readCheckout(state: Pick<State, "shop" | "checkoutId">, signal: AbortSignal): Promise<Checkout> {
    const args = { shop: state.shop, id: state.checkoutId };
    const token = await tokenIfAny();
    try {
      return CheckoutSchema.parse(await client.call("get_checkout", args, { signal, token }));
    } catch (error) {
      if (!(error instanceof ShopError && error.kind === "unauthorized") || token === undefined) throw error;
      await account.rejected(token);
      return CheckoutSchema.parse(await client.call("get_checkout", args, { signal }));
    }
  }

  /**
   * The store's public face, and what only the catalog says about the item. The checkout knows neither. Without
   * this, the order could not be found again later, so it comes before a checkout is opened.
   */
  async function describeItem({ merchant, request, signal }: RouteContext): Promise<Item | Failure> {
    const catalog = { id: request.sku, context: { address_country: country, currency: merchant.currency }, filters: { ships_to: { country }, available: false } };
    const { product } = ProductAnswerSchema.parse(await client.call("get_product", { catalog }, { signal }));
    const variant = product.variants.find(({ id, seller }) => id === request.sku && seller.domain === merchant.id);
    if (variant === undefined) return { code: "OUT_OF_STOCK", message: "The store does not sell this item to your country any more." };
    if (variant.requires?.selling_plan === true) return { code: "MERCHANT_ERROR", message: "The store only sells this item as a subscription, and BrowserNet only buys things once." };
    return { name: plain(variant.seller.name, 80) || merchant.id, site: siteHost(variant.seller.url), productUrl: webUrl(variant.url, true), secondhand: conditionOf(variant) === "secondhand" };
  }

  async function openCheckout(ctx: RouteContext, destination: Destination, token: string | undefined): Promise<Checkout> {
    const { merchant, request, signal } = ctx;
    const shop = merchant.id;
    let checkout = CheckoutSchema.parse(
      await client.call(
        "create_checkout",
        {
          shop,
          checkout: {
            line_items: [{ item: { id: request.sku }, quantity: request.quantity }],
            // The owner reviews and pays, on the store's page.
            context: { address_country: country, currency: merchant.currency, reviewer: "human" },
          },
          meta: { "idempotency-key": randomUUID() },
        },
        { signal, token },
      ),
    );
    ctx.note("shop.checkout_opened", { status: checkout.status });
    for (let i = 0; i < MAX_UPDATES; i++) {
      const next = nextUpdate(checkout, destination);
      if (next === null) break;
      checkout = CheckoutSchema.parse(await client.call("update_checkout", { shop, id: checkout.id, checkout: next, meta: { "idempotency-key": randomUUID() } }, { signal, token }));
      ctx.note("shop.checkout_updated", { status: checkout.status });
    }
    return checkout;
  }

  async function searchOrders(state: State, query: string, since: number, signal: AbortSignal): Promise<OrderRecord[] | null> {
    const token = await tokenIfAny();
    if (token === undefined) return null;
    const from = new Date(since - DAY_MS).toISOString().slice(0, 10);
    try {
      const answer = await client.call("search_orders", { orders: { query: query.slice(0, 200), filters: { status: "all", date: { from } }, pagination: { limit: 10 } } }, { signal, token });
      return OrderSearchSchema.parse(answer).orders;
    } catch (error) {
      if (error instanceof ShopError && error.kind === "unauthorized") await account.rejected(token);
      signal.throwIfAborted();
      return null;
    }
  }

  const hostsOf = ({ shop, site }: State): string[] => (site === null ? [shop] : [shop, site]);

  /** News about an order that is on record, or null when Shop does not show it. */
  async function followOrder(ctx: RouteContext, state: State, known: Order): Promise<InspectResult> {
    const orders = await searchOrders(state, known.label ?? state.storeName, Date.parse(state.openedAt), ctx.signal);
    if (orders === null) return { kind: "none", conclusive: false, detail: "Shop's order history cannot be read right now" };
    const store = { hosts: hostsOf(state), storeName: state.storeName };
    const guess = (): OrderRecord | undefined => {
      const since = Date.parse(ctx.payableSince ?? state.openedAt);
      const [only, ...others] = placedSince(orders, { ...store, ...state, total: known.total, currency: known.currency, since }, ctx.merchant.origin).filter(({ exact }) => exact);
      return others.length > 0 ? undefined : orders.find(({ id }) => id === only?.order.id);
    };
    const record =
      orders.find(({ id }) => id === known.id) ??
      (known.label === undefined ? guess() : orders.find((candidate) => candidate.label === known.label && isFromStore(candidate, store)));
    if (record === undefined) return { kind: "none", conclusive: false, detail: "Shop does not show the order yet" };
    return { kind: "order", order: toOrder(record, known) };
  }

  /** What the owner bought at this store since they could pay, or undefined when nobody looked. */
  async function findCandidates({ payableSince, purchaseId, merchant, signal }: RouteContext, state: State): Promise<OrderCandidate[] | undefined> {
    if (payableSince === null || !maySearch(purchaseId)) return undefined;
    const since = Date.parse(payableSince);
    const orders = await searchOrders(state, state.storeName, since, signal);
    return orders === null ? undefined : placedSince(orders, { ...state, hosts: hostsOf(state), since }, merchant.origin);
  }

  const cautionsFor = (checkout: Checkout): Caution[] => (asksMore(checkout) ? [{ code: "MERCHANT_ASKS_MORE" }] : []);

  /** Whether another order search is allowed for this purchase now. Counts it when it is. */
  function maySearch(purchaseId: string): boolean {
    const now = clock();
    const { count, last } = searches.get(purchaseId) ?? { count: 0, last: Number.NEGATIVE_INFINITY };
    if (now - last < (count < EAGER_SEARCHES ? EAGER_SEARCH_GAP_MS : SEARCH_GAP_MS)) return false;
    searches.set(purchaseId, { count: count + 1, last: now });
    return true;
  }

  return {
    route: "shop",
    inspectEvery: { checkoutMs: 15_000, orderMs: SEARCH_GAP_MS },

    async quote(ctx) {
      const { merchant, signal } = ctx;
      let token: string | undefined;
      try {
        const delivery = await account.delivery(signal);
        if ("code" in delivery) return failed(delivery);
        const deliverTo = addressKey(delivery.destination);
        if (deliverTo === null) return failed({ code: "ACCOUNT_NOT_READY", message: "Your address in Shop has no street. Complete it in Shop." });
        const item = await describeItem(ctx);
        if ("code" in item) return failed(item);
        token = await account.token();
        const checkout = await openCheckout(ctx, delivery.destination, token);
        const problem = obstacle(checkout);
        if (problem !== null) return failed(problem);
        if (deliversElsewhere(checkout, deliverTo)) return failed({ code: "MERCHANT_ERROR", message: "The store's checkout would deliver to another address than yours." });
        const { lines, totals, currency } = observe(checkout, merchant.origin);
        const now = clock();
        const state: State = {
          checkoutId: checkout.id,
          shop: merchant.id,
          site: item.site,
          storeName: item.name,
          title: lines[0]?.title ?? "",
          quantity: ctx.request.quantity,
          total: totals.total,
          currency,
          deliverTo,
          openedAt: new Date(now).toISOString(),
        };
        if (paymentPage(checkout, hostsOf(state)) === null) return failed({ code: "PROTOCOL_ERROR", message: "The store gave no payment page that BrowserNet knows to be the store's or Shop's." });
        return {
          kind: "quoted",
          quote: {
            merchantId: merchant.id,
            merchantOrigin: merchant.origin,
            route: "shop",
            lines,
            totals,
            currency,
            quotedAt: new Date(now).toISOString(),
            expiresAt: new Date(Math.max(Date.parse(checkout.expires_at ?? "") || now + 6 * 60 * 60_000, now)).toISOString(),
          },
          routeState: state,
          merchantName: item.name,
          review: reviewOf(checkout, item.productUrl),
          cautions: [...cautionsFor(checkout), ...(item.secondhand ? [{ code: "SECONDHAND" } as const] : [])],
        };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof z.ZodError) return failed({ code: "PROTOCOL_ERROR", message: "The store's checkout could not be read." });
        if (error instanceof ShopError && error.kind === "unauthorized" && token !== undefined) await account.rejected(token);
        return failed(toFailure(error));
      }
    },

    async execute(ctx, _quote, routeState, hooks) {
      const { merchant, signal } = ctx;
      let page: string | null;
      try {
        const state = StateSchema.parse(routeState);
        const checkout = await readCheckout(state, signal);
        const expired = Date.parse(checkout.expires_at ?? "") <= clock();
        const problem = expired ? ({ code: "QUOTE_EXPIRED", message: "The store's checkout has expired." } as const) : obstacle(checkout);
        if (problem !== null) return failed(problem);
        if (deliversElsewhere(checkout, state.deliverTo)) return failed({ code: "TERMS_CHANGED", message: "The checkout would deliver to another address than the one that was approved." });
        page = paymentPage(checkout, hostsOf(state));
        if (page === null) return failed({ code: "PROTOCOL_ERROR", message: "The store gave no payment page that BrowserNet knows to be the store's or Shop's." });
        await hooks.confirmHandoff(observe(checkout, merchant.origin), { review: reviewOf(checkout, null), cautions: cautionsFor(checkout) });
      } catch (error) {
        if (error instanceof CheckoutHalt) throw error;
        signal.throwIfAborted();
        if (error instanceof z.ZodError) return failed({ code: "PROTOCOL_ERROR", message: "The store's checkout could not be read." });
        return failed(toFailure(error));
      }
      return { kind: "handoff", handoff: { reason: "OWNER_PAYMENT", message: "Everything is checked. Pay on the store's own page to place the order.", continueUrl: page } };
    },

    async inspect(ctx, routeState): Promise<InspectResult> {
      const { signal, order: known } = ctx;
      const state = StateSchema.parse(routeState);
      if (known !== null) return followOrder(ctx, state, known);

      let over: { detail: string; paid: boolean } | null = null;
      try {
        const checkout = await readCheckout(state, signal);
        const { status, order } = checkout;
        if (status === "completed" && order != null) {
          // The owner may have picked faster delivery on the store's page, so the approved total is only the fallback.
          const { total, currency } = amountPaid(checkout) ?? state;
          const label = plain(order.label ?? "", 60);
          return {
            kind: "order",
            order: {
              id: plain(order.id, 120),
              ...(label === "" ? {} : { label }),
              permalinkUrl: webUrl(order.permalink_url) ?? ctx.merchant.origin,
              status: "placed",
              total,
              currency,
              refunded: 0,
            },
          };
        }
        if (status === "completed") over = { detail: "the store says that the checkout was completed, but not with which order", paid: true };
        else if (status === "canceled") over = { detail: "the store closed the checkout", paid: false };
        else if (status !== "complete_in_progress" && Date.parse(checkout.expires_at ?? "") <= clock()) over = { detail: "the checkout expired", paid: false };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ShopError && error.has("checkout_not_found")) over = { detail: "the store no longer has the checkout", paid: false };
        else if (!(error instanceof ShopError || error instanceof z.ZodError || error instanceof UnreadableCheckout)) throw error;
      }

      const candidates = await findCandidates(ctx, state);
      const found = candidates === undefined ? {} : { candidates };
      if (over === null) return { kind: "none", conclusive: false, detail: "not paid yet, as far as the store says", ...found };
      // Only a history that could be read shows that nothing was bought.
      return { kind: "closed", detail: over.detail, unpaid: !over.paid && candidates?.length === 0, ...found };
    },
  };
}
