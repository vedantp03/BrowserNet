import { randomUUID } from "node:crypto";
import { type Caution, CheckoutHalt, type Failure, type InspectResult, type Listing, type Order, type OrderCandidate, type QuoteResult, type RouteAdapter, type RouteContext, type StoreRecord } from "@browsernet/contracts";
import { z } from "zod";
import { conditionOf, itemPage, ProductAnswerSchema } from "./catalog.ts";
import { addressKey, amountPaid, asksMore, CheckoutSchema, deliversElsewhere, isUnexplained, nextUpdate, observe, obstacle, paymentPage, problemCodes, reviewOf, UnreadableCheckout, type Checkout, type Destination } from "./checkout.ts";
import { ShopError, type ShopClient, wait } from "./client.ts";
import { CLOCK_TOLERANCE_MS, isFromStore, numberIn, OrderSearchSchema, placedSince, toOrder, type OrderRecord } from "./orders.ts";
import { siteHost } from "./store-domain.ts";
import { plain, webUrl } from "./text.ts";
import type { StoreTrust, Verdict } from "./trust.ts";

/** What the route needs from the owner's Shop account. */
export interface DeliveryAccount {
  /** Undefined when nobody is signed in. Throws ShopError when Shop cannot say. */
  token(): Promise<string | undefined>;
  /**
   * A call was refused with this token. That can be about one store only, so Shop is asked whether it still
   * accepts the token, and the sign-in is only renewed or ended when it does not.
   */
  rejected(token: string, signal: AbortSignal): Promise<void>;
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
const SECOND_LOOK_MS = 2_000;
/** Shop asks not to poll order searches. The first few cover an owner who pays right away. */
const EAGER_SEARCHES = 5;
const EAGER_SEARCH_GAP_MS = 60_000;
const SEARCH_GAP_MS = 10 * 60_000;
/** How long an order that the store has not numbered waits before it is looked for by what was bought. */
const GUESS_AFTER_MS = 60 * 60_000;
const DAY_MS = 86_400_000;

interface Item {
  /** What the store calls itself. */
  name: string;
  site: string | null;
  productUrl: string | null;
  secondhand: boolean;
  listing: Listing | null;
  store: StoreRecord;
}

const distrusted = ({ kind, reason }: Exclude<Verdict, { kind: "trusted" }>): Failure => ({ code: kind === "refused" ? "STORE_NOT_TRUSTED" : "MERCHANT_ERROR", message: reason });

/** With the names of the store and the item once they are known, because the owner hears of some failures. */
const failed = (failure: Failure, item: Item | null = null): QuoteResult & { kind: "failed" } => ({
  kind: "failed",
  failure,
  ...(item !== null && { merchantName: item.name }),
  ...(item?.listing != null && { listing: item.listing }),
});

/** What a failed call means for the purchase, before anything could have been paid. */
function toFailure(error: unknown): Failure {
  if (error instanceof UnreadableCheckout) return { code: "PROTOCOL_ERROR", message: error.message };
  if (!(error instanceof ShopError)) throw error;
  if (error.kind === "unauthorized") return { code: "ACCOUNT_NOT_READY", message: "Shop has ended the connection to your account." };
  if (error.kind === "rate_limited") return { code: "MERCHANT_ERROR", message: "Shop is limiting how many checkouts BrowserNet may open. Try again in a few minutes." };
  if (error.kind === "unavailable") return { code: "MERCHANT_ERROR", message: "The store's checkout did not answer. Nothing was charged." };
  const said = error.messages.map(({ content }) => plain(content ?? "", 300)).find((text) => text !== "");
  const details = said === undefined ? {} : { observed: said };
  if (error.has("checkout_not_found")) return { code: "QUOTE_EXPIRED", message: "The store no longer has this checkout." };
  if (error.has("discovery_failed")) return { code: "MERCHANT_ERROR", message: "This store cannot be reached through Shop.", ...details };
  if (error.has("invalid") || error.has("not_found")) return { code: "OUT_OF_STOCK", message: "The store does not sell this item any more.", ...details };
  return { code: "MERCHANT_ERROR", message: "The store refused the checkout.", ...details };
}

export function createShopRoute({ client, account, country, trust, clock = Date.now, secondLookMs = SECOND_LOOK_MS }: { client: ShopClient; account: DeliveryAccount; trust: StoreTrust; country: string; clock?: () => number; secondLookMs?: number }): RouteAdapter {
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
      await account.rejected(token, signal);
      return CheckoutSchema.parse(await client.call("get_checkout", args, { signal }));
    }
  }

  /** For the log: how the checkout is, and what the store calls its problems. */
  const looks = (checkout: Checkout): Record<string, unknown> => {
    const problems = problemCodes(checkout);
    return { status: checkout.status, ...(problems !== "" && { problems }) };
  };

  /** The checkout once more, a little later, when something unknown is in the way that may have been over in a moment. */
  async function lookTwice(ctx: RouteContext, shop: string, checkout: Checkout): Promise<Checkout> {
    if (!isUnexplained(checkout)) return checkout;
    await wait(secondLookMs, ctx.signal);
    const again = await readCheckout({ shop, checkoutId: checkout.id }, ctx.signal);
    ctx.note("shop.checkout_read_again", looks(again));
    return again;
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
    // An agent can ask for any store by its name, also for one that no search would have shown it.
    const verdict = await trust.check(variant.seller, signal, true);
    if (verdict.kind !== "trusted") return distrusted(verdict);
    const title = plain(product.title, 200);
    const { amount: price, currency } = variant.price;
    return {
      name: plain(variant.seller.name, 80) || merchant.id,
      site: siteHost(variant.seller.url),
      productUrl: itemPage(variant),
      secondhand: conditionOf(variant) === "secondhand",
      listing: title === "" ? null : { title, price, currency },
      store: verdict.record,
    };
  }

  async function openCheckout(ctx: RouteContext, destination: Destination, token: string | undefined): Promise<Checkout> {
    const { merchant, request, signal } = ctx;
    const shop = merchant.id;
    const opened = CheckoutSchema.parse(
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
    ctx.note("shop.checkout_opened", looks(opened));

    async function withDelivery(checkout: Checkout): Promise<Checkout> {
      let current = checkout;
      for (let i = 0; i < MAX_UPDATES; i++) {
        const next = nextUpdate(current, destination);
        if (next === null) break;
        current = CheckoutSchema.parse(await client.call("update_checkout", { shop, id: current.id, checkout: next, meta: { "idempotency-key": randomUUID() } }, { signal, token }));
        ctx.note("shop.checkout_updated", looks(current));
      }
      return current;
    }

    const first = await withDelivery(opened);
    const second = await lookTwice(ctx, shop, first);
    return second === first ? first : withDelivery(second);
  }

  async function searchOrders(state: State, query: string, since: number, signal: AbortSignal): Promise<OrderRecord[] | null> {
    const token = await tokenIfAny();
    if (token === undefined) return null;
    const from = new Date(since - DAY_MS).toISOString().slice(0, 10);
    try {
      const answer = await client.call("search_orders", { orders: { query: query.slice(0, 200), filters: { status: "all", date: { from } }, pagination: { limit: 10 } } }, { signal, token });
      return OrderSearchSchema.parse(answer).orders;
    } catch (error) {
      if (error instanceof ShopError && error.kind === "unauthorized") await account.rejected(token, signal);
      signal.throwIfAborted();
      return null;
    }
  }

  const hostsOf = ({ shop, site }: State): string[] => (site === null ? [shop] : [shop, site]);

  /** News about an order that is on record, or null when Shop does not show it. */
  async function followOrder(ctx: RouteContext, state: State, { label: recorded, ...unnumbered }: Order): Promise<InspectResult> {
    const label = numberIn(recorded, [state.title]);
    const before: Order = { ...unnumbered, ...(label !== undefined && { label }) };
    const number = label === undefined ? await numberInCheckout(state, before.id, ctx.signal) : undefined;
    const known = number === undefined ? before : { ...before, label: number };
    // The number is news even when Shop has nothing to add to it.
    const orNumber = (detail: string): InspectResult => (number === undefined ? { kind: "none", conclusive: false, detail } : { kind: "order", order: known });
    if (known.label === undefined && !maySearch(ctx.purchaseId)) return orNumber("the store has not given the order a number yet");
    const orders = await searchOrders(state, known.label ?? state.storeName, Date.parse(state.openedAt), ctx.signal);
    if (orders === null) return orNumber("Shop's order history cannot be read right now");
    const store = { hosts: hostsOf(state), storeName: state.storeName };
    // Only once every order from back then has had the time to show up, because the first one to do so may be another.
    const orderedAt = Date.parse(ctx.orderedAt ?? "");
    const guess = (): OrderRecord | undefined => {
      if (!(clock() - orderedAt >= GUESS_AFTER_MS)) return undefined;
      const since = Date.parse(ctx.payableSince ?? state.openedAt);
      const [only, ...others] = placedSince(orders, { ...store, ...state, total: known.total, currency: known.currency, since }, ctx.merchant.origin).filter(({ exact, placedAt }) => exact && Date.parse(placedAt) <= orderedAt + CLOCK_TOLERANCE_MS);
      return others.length > 0 ? undefined : orders.find(({ id }) => id === only?.order.id);
    };
    const named = orders.find(({ id }) => id === known.id) ?? (known.label === undefined ? undefined : orders.find((candidate) => candidate.label === known.label && isFromStore(candidate, store)));
    const record = named ?? (known.label === undefined ? guess() : undefined);
    if (record === undefined) return orNumber("Shop does not show the order yet");
    return { kind: "order", isGuess: named === undefined, order: { ...toOrder(record, known), ...(known.label !== undefined && { label: known.label }) } };
  }

  /** A store can take a moment to number an order. Its checkout is the only place that surely means this one. */
  async function numberInCheckout(state: State, orderId: string, signal: AbortSignal): Promise<string | undefined> {
    try {
      const { order } = await readCheckout(state, signal);
      return order?.id === orderId ? numberIn(order.label, [state.title]) : undefined;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ShopError || error instanceof z.ZodError) return undefined;
      throw error;
    }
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

  /** Names the item, and nobody should have to see to their account for one that is not for sale. */
  async function notReady(ctx: RouteContext, failure: Failure): Promise<QuoteResult> {
    const found = await describeItem(ctx).catch((error: unknown) => {
      if (error instanceof z.ZodError || (error instanceof ShopError && error.kind !== "refused")) return null;
      throw error;
    });
    return found !== null && "code" in found ? failed(found) : failed(failure, found);
  }

  async function quote(ctx: RouteContext, isRetry = false): Promise<QuoteResult> {
    const { merchant, signal } = ctx;
    let token: string | undefined;
    let item: Item | null = null;
    try {
      const delivery = await account.delivery(signal);
      if ("code" in delivery) return delivery.code === "ACCOUNT_NOT_READY" ? await notReady(ctx, delivery) : failed(delivery);
      const found = await describeItem(ctx);
      if ("code" in found) return failed(found);
      item = found;
      const deliverTo = addressKey(delivery.destination);
      if (deliverTo === null) return failed({ code: "ACCOUNT_NOT_READY", message: "Your address in Shop has no street. Complete it in Shop." }, item);
      token = await account.token();
      const checkout = await openCheckout(ctx, delivery.destination, token);
      const problem = obstacle(checkout);
      if (problem !== null) return failed(problem, item);
      if (deliversElsewhere(checkout, deliverTo)) return failed({ code: "MERCHANT_ERROR", message: "The store's checkout would deliver to another address than yours." }, item);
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
      if (paymentPage(checkout, hostsOf(state)) === null) return failed({ code: "PROTOCOL_ERROR", message: "The store gave no payment page that BrowserNet knows to be the store's or Shop's." }, item);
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
        store: item.store,
        review: reviewOf(checkout, item.productUrl),
        cautions: [...cautionsFor(checkout), ...(item.secondhand ? [{ code: "SECONDHAND" } as const] : [])],
      };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof z.ZodError) return failed({ code: "PROTOCOL_ERROR", message: "The store's checkout could not be read." }, item);
      if (error instanceof ShopError && error.kind === "unauthorized" && token !== undefined) {
        try {
          await account.rejected(token, signal);
          const next = await account.token();
          // A connection that can be renewed has a new token by now, and the owner need not hear of it.
          if (next !== undefined && next !== token && !isRetry) return quote(ctx, true);
          // Shop is fine with the sign-in, so connecting it again would not help.
          if (next !== undefined) return failed({ code: "MERCHANT_ERROR", message: "This store did not accept your Shop sign-in, although Shop does." }, item);
        } catch (problem) {
          signal.throwIfAborted();
          if (!(problem instanceof ShopError)) throw problem;
          return failed(toFailure(problem), item);
        }
      }
      return failed(toFailure(error), item);
    }
  }

  return {
    route: "shop",
    inspectEvery: { checkoutMs: 15_000, orderMs: SEARCH_GAP_MS },
    quote: (ctx) => quote(ctx),

    async execute(ctx, _quote, routeState, hooks) {
      const { merchant, signal } = ctx;
      let page: string | null;
      try {
        const state = StateSchema.parse(routeState);
        // A price stays open for hours. The store may have been blocked since, or be from before stores were checked.
        const verdict = await trust.check({ domain: state.shop, url: state.site === null ? null : `https://${state.site}` }, signal, true);
        if (verdict.kind !== "trusted") return failed(distrusted(verdict));
        const checkout = await lookTwice(ctx, state.shop, await readCheckout(state, signal));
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
          const label = numberIn(order.label, [state.title]);
          return {
            kind: "order",
            order: {
              id: plain(order.id, 120),
              ...(label === undefined ? {} : { label }),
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
