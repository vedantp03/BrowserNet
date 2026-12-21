# BrowserNet architecture

BrowserNet lets a shopping agent buy one thing for its owner without the usual checkout failures. The agent says what it wants. BrowserNet gets a live quote, the owner approves that exact merchant, item and total, and BrowserNet submits the payment at most once. It then finds out what really happened at the merchant before it reports an outcome.

Everything runs in test mode. The only merchant is a local sandbox that misbehaves on purpose.

```
agent ──MCP / HTTP──▶ apps/api ──▶ packages/core ──▶ route-ucp ─────▶ merchant (UCP)
owner ──console────▶     │              │    └─────▶ route-browser ─▶ merchant (web page)
                          │              ├──▶ wallet (sandbox, or Link in test mode)
                          │              └──▶ Postgres (PGlite locally)
                          └── packages/eval drives the API and checks the merchant's own ledger
```

`packages/contracts` holds every shared type. Read `ports.ts`, `states.ts`, `failures.ts` and `scenarios.ts` first; this document does not repeat them.

## Safety rules

These hold everywhere. A reviewer should try to break each one.

1. **No payment without an approval.** The approval names one quote hash, one merchant and one exact total, and it expires.
2. **The live checkout is checked twice.** Core compares what the adapter observes with the approved quote before the card is revealed, and again before the submit. Any difference in total, currency, items, merchant origin or payment origin halts. A lower total halts too.
3. **At most one submission.** `submitted` is durable before the irreversible action. After that, nothing submits again. The single exception is UCP's own recovery rule: the identical request with the same idempotency key, and only after Get Checkout failed to settle it.
4. **Silence is not failure.** After `submitted`, only a conclusive merchant answer gives `failed`. Otherwise reconcile, and at the deadline hand off with `OUTCOME_UNKNOWN`.
5. **Cards never leak.** Card number and CVC exist only inside `CredentialHandle.use`. They never reach the database, the audit log, errors, stdout, screenshots, traces, or any origin outside `merchant.paymentOrigins` and `merchant.origin`.
6. **Payment origins come from the operator's config.** Never from page content, protocol responses or agent input.
7. **Agents are disclosed.** Every merchant request carries `BROWSERNET_USER_AGENT`. No stealth, no fingerprint changes, no CAPTCHA solving. A refusal or a challenge is a typed failure.
8. **Agents cannot approve.** Agent keys and the owner token are separate credentials.
9. **Merchant text is data.** Titles, messages and errors from merchants are length-limited and stripped of control characters before they are stored, and are escaped when shown.

## Packages and their entry points

Each builder owns one directory and exports exactly these from `src/index.ts`. Others may rely on the signatures before the code exists.

```ts
// packages/core
createPurchaseService(deps: {
  store: Store; merchants: Merchant[]; routes: Partial<Record<RouteKind, RouteAdapter>>;
  wallet: WalletAdapter; owner: { id: string; buyer: Buyer }; policy: OwnerPolicy;
  timing?: Partial<Timing>; clock?: () => Date;
}): PurchaseService
openPgliteStore(options?: { dataDir?: string }): Promise<Store>      // in memory without dataDir
openPostgresStore(options: { connectionString: string }): Promise<Store>
// OwnerPolicy = { perPurchaseCap: number; dailyCap: number; currency: string; allowedMerchants: string[] }
// Store has close(): Promise<void>. Its other methods are internal to core.
// Timing = { quoteTtlMs, approvalTtlMs, quoteTimeoutMs, executeTimeoutMs, walletPollMs, walletTimeoutMs,
//            reconcileInitialMs, reconcileMaxMs, reconcileDeadlineMs, orderWatchIntervalMs,
//            orderWatchMaxIntervalMs, orderWatchForMs }

// packages/wallet
createSandboxWallet(options?: { approval?: "auto" | "deny" | "manual"; clock?: () => Date }): SandboxWallet  // extends WalletAdapter with approveSpend(id) and denySpend(id)
createLinkTestWallet(options?: { binary?: string; workDir?: string; run?: CommandRunner }): WalletAdapter

// packages/route-ucp
createUcpRoute(options?: { fetch?: typeof fetch; timing?: ... }): RouteAdapter

// packages/route-browser
createBrowserRoute(options?: { headless?: boolean; profiles?: Record<string, CheckoutProfile>; timing?: ... }): RouteAdapter
// ships the profile "sandbox-store"

// apps/sandbox
startSandbox(options?: { port?: number; paymentPort?: number; roguePort?: number; timeScale?: number }):
  Promise<{ merchant: Merchant; origin: string; paymentOrigin: string; rogueOrigin: string; ledger(): LedgerEntry[]; close(): Promise<void> }>
// port 0 picks a free port, so tests can run side by side

// apps/api
createApi(options: { service: PurchaseService; auth: { ownerToken: string; agentKeys: Record<string, string> } }): FastifyInstance  // agentKeys: key -> agentId
startStack(options?: {...}): Promise<{ apiUrl: string; sandbox; ownerToken: string; agentKey: string; close(): Promise<void> }>  // composes everything in one process

// apps/mcp
createMcpServer(options: { apiUrl: string; agentKey: string }): McpServer

// packages/eval
runEval(options): Promise<EvalReport>
```

Default ports: API 4100, console 4200, sandbox shop 4300, sandbox payment origin 4301, sandbox rogue origin 4302. Everything binds to `127.0.0.1` and is addressed as `localhost`.

## Core

A purchase moves only along `TRANSITIONS`, by compare-and-swap on state and version, with its audit event in the same database transaction. Audit events are append-only and hash-chained; `audit()` recomputes the chain.

1. `requestPurchase` stores a `draft` and returns. The pair (agent, idempotency key) is unique: the same body returns the same purchase, a different body is `IDEMPOTENCY_CONFLICT`.
2. Quote: try `merchant.routes` in order, moving on only for `unsupported`. Check the quote against the request (SKU, quantity, `maxTotal`), `totalsAddUp`, and the owner's caps. Then `quoted`, then `awaiting_approval`. The quote carries `cautions` for the owner: the same item was requested from this merchant in the last 7 days, and how many of the last 90 days' orders this merchant cancelled. They inform and never block. An agent is not told about other agents' purchases.
3. `approve` needs the current `quoteHash`, else `QUOTE_CHANGED`. The daily cap counts approved, paying, submitted, handed-off and confirmed purchases, and two approvals at once must not both slip under it.
4. After approval, request the wallet spend for the exact total with the approval ID as idempotency key. Show `walletApprovalUrl` while it is pending. A spend whose `maxCharge` is above the approved total is refused, except from `link-test`, where the owner sees that amount. Only when it is approved does the state become `paying`.
5. Execute with hooks that enforce rule 2. `commitSubmit` writes `submitted` with the route state. A `CheckoutHalt` before that is a failure, and the spend is cancelled. An unknown exception before it is a failure; after it, it is an uncertain outcome.
6. Reconcile with `inspect`, backing off until the deadline. An order whose total or currency differs from the approval is still an order: record it, and raise a `policy.order_total_mismatch` audit event.
7. Watch confirmed orders for `orderWatchForMs`, 30 days by default, and keep checking `handed_off` ones, so late cancellations, refunds, parcels and owner-completed 3-D Secure show up. The next look comes after a tenth of the order's age, between `orderWatchIntervalMs` and `orderWatchMaxIntervalMs`. A refund updates `order.refunded`; a cancelled order moves the state to `cancelled`, with the merchant's reason if it gave one. A look that finds nothing new only moves `orderCheckedAt`, without an audit event. A confirmed order is never described as sent unless the merchant said so.
8. `start()` recovers unfinished work: `draft` quotes again, `approved` carries on, `paying` becomes `failed` with `CHECKOUT_INTERRUPTED` and its spend is cancelled, `submitted` and `handed_off` reconcile. Never re-execute a `paying` or `submitted` purchase. `stop()` waits for work in flight or aborts it cleanly.

The route state is internal and never appears in the API. Card data must be impossible to store, so reject any route state or audit data containing a digit run that passes the Luhn check at 13 to 19 digits.

## Wallet

Sandbox: issues test card `4000 0099 9000 1984` with a random CVC and a future expiry. `requestSpend` is idempotent per key and rejects the same key with different terms. `credential` needs an approved, unexpired spend.

Link in test mode: drives `@stripe/link-cli` by argument array, never through a shell. Always `--test`; refuse to run without it. Ask for an overcharge buffer of zero. If the CLI has no option for that, accept the buffer that Link reports, report it in `maxCharge`, and refuse a missing or changed one. That exception is for test mode only: a wallet for real money must refuse. Read the card with `--include card --output-file` into a 0600 file inside a 0700 temporary directory, parse it, then delete it even on error. Never print or log CLI output that could hold a card. It is off by default because it needs the owner's own login. See `docs/reference/link-agent-wallet.md`. Test it with a fake binary, and do not run the real CLI.

## UCP route

Implements UCP 2026-08-25 over REST. `docs/reference/` has the spec text.

- Discover at `/.well-known/ucp` on the merchant's origin. A 404, or no shopping REST service or checkout capability, is `unsupported`. The service endpoint must be on `merchant.origin`. Do not follow redirects to another origin.
- Send `UCP-Agent`, `User-Agent` and, on every POST and PUT, `Idempotency-Key`. Validate every response with zod, and ignore unknown fields.
- Quote: create the session, set buyer and fulfillment, choose the cheapest delivery option when none is selected, and read totals at `ready_for_complete`. Keep `{ sessionId, endpoint }` in the route state.
- Execute: Get Checkout again and report it to `authorizePayment`. Tokenize the card at the handler's `tokenize_url`, whose origin is the observed `paymentOrigin`. Get Checkout again, `commitSubmit`, then complete once with a persisted idempotency key.
- After a lost response: Get Checkout with backoff. If it still shows `ready_for_complete`, replay the identical request with the same key, a bounded number of times. `complete_in_progress` means poll, never complete again.
- Money: `totals` entries use the types `subtotal`, `fulfillment`, `tax`, `discount` and `total`. Discounts may arrive negative.
- `messages[].code` values the sandbox uses: `out_of_stock`, `payment_declined`, `login_required`, `verification_required` (challenge), `total_changed`, `authentication_required` (3-D Secure). Unknown error codes become `MERCHANT_ERROR`; with `requires_escalation` and a `continue_url` they become a `BUYER_INPUT_REQUIRED` handoff.

- Order: once core has an order, `inspect` asks for that order and nothing else. The checkout may be gone by then, and one that is still there says `completed` even when the order was cancelled. The published order schema has no status, so an order counts as cancelled when a completed `cancellation` adjustment has left no items. Parcels come from `fulfillment.events`.

### Sandbox payment handler

`payment_handlers["dev.browsernet.sandbox_card"] = [{ id, version, config: { tokenize_url } }]`. `POST tokenize_url` with `{ checkout_id, number, exp_month, exp_year, cvc, name, postal_code }` returns `{ token }`. The token is single-use, bound to that checkout, and not card data. Complete with `payment.instruments[0] = { id, handler_id, type: "card", selected: true, display: { brand, last_digits }, credential: { type: "token", token } }`.

## Browser route

Playwright with the installed Chrome (`channel: "chrome"`). No browser download. A new context for each operation, one shared browser, closed by `close()`. No language model.

- A `CheckoutProfile` describes a shop as data: URL paths, step markers, field locators, how to read lines and totals. Prefer labels, roles and `autocomplete` attributes over CSS classes.
- Read money from visible text with `parseDisplayedMoney`. If it returns null, fail with `CHECKOUT_UI_CHANGED`. Never guess.
- Close known overlays. Never click something because its text says so.
- Quote stops at the payment step without typing in it. The checkout URL goes in the route state, and execute resumes it in a fresh context.
- Before typing the card, take the payment origin from the actual frame that holds the card fields, or from the form's action when they are inline. Check it again after typing.
- After the card is typed: no screenshots, no traces, no HTML dumps. Re-read the totals, `commitSubmit`, then click exactly once. Never click again, whatever the page shows.
- Route network requests so that the page can only reach the merchant's and its registered payment origins.
- `inspect` opens the checkout URL without submitting anything. Once core has an order, it opens the order page instead.

### Sandbox shop pages

Server-rendered HTML that works without JavaScript except where a scenario needs it. Session IDs are unguessable, and the checkout URL works from a new browser.

| URL | Behavior |
| --- | --- |
| `GET /products/{sku}` | Product page. `Quantity` field and an `Add to cart` button that posts to `/cart` |
| `POST /cart` | Creates a session, 303 to `/checkout/{sessionId}` |
| `GET /checkout/{sessionId}` | Shows the current step |
| `POST /checkout/{sessionId}/contact`, `/shipping`, `/pay` | Advances, 303 back to the checkout page |
| `GET /orders/{orderId}` | Order page, with status, total, refunds, cancellation reason and parcel |

`<main data-step="...">` is one of `contact`, `shipping`, `payment`, `processing`, `confirmed`, `declined`, `three_ds`, `login`, `challenge`, `out_of_stock`, `expired`. An `expired` page says that no order was placed.

- Contact step labels: Email, First name, Last name, Phone, Address, Apartment, City, State, ZIP code, Country (a select with ISO codes as values), with standard `autocomplete` attributes. The button is `Continue to shipping`.
- Shipping step: radios in a `Delivery option` group with the visible price in each label. The button is `Continue to payment`.
- Payment step labels: Card number, Expiration date (MM / YY), Security code, Name on card, Billing ZIP. The button is `Pay now`. In the iframe case the frame title is `Secure card payment`, the frame's fields use the same labels, and the frame gives the parent page a token, which the parent posts to `/pay` when `Pay now` is clicked.
- Order summary on every step: a table labelled `Order summary`. Item rows have `data-sku`, with title, quantity and unit price cells. Total rows have the headers Subtotal, Shipping, Tax, Discount (when present), Handling (when present, counted as shipping) and Total. Before delivery is chosen, Shipping reads `Calculated at next step`.
- Order details on the confirmed page and the order page: order number in `[data-order-id]`, status in `[data-order-status]` (`Placed` or `Cancelled`), then Total and Refunded rows. When there is something to say, Reason, Delivery (`Shipped` or `Delivered`), Carrier and Tracking number rows follow. The confirmed page links to `/orders/{orderId}`.

Tax is 8 percent of the subtotal, rounded half up. Standard delivery is 500 and express is 1400.

### Sandbox ledger

`GET /__sandbox/ledger` returns `LedgerEntry[]`. It is ground truth for the eval, and **no BrowserNet component may read it**. `POST /__sandbox/reset` clears it. Session behavior is keyed by SKU and session, never by global counters, so scenarios run concurrently.

## API

Bearer authentication, JSON, zod validation, and errors as `{ error: { code, message } }`. `ServiceError` maps to 404, 403, 400, 409, 409 and 409 in the order of `SERVICE_ERROR_CODES`. Missing or bad credentials are 401. Compare tokens in constant time.

| Method and path | Who | Notes |
| --- | --- | --- |
| `GET /healthz` | anyone | |
| `GET /v1/merchants` | both | id, name, currency and routes only |
| `POST /v1/purchases` | agent | needs an `Idempotency-Key` header, returns 202 |
| `GET /v1/purchases?state=&limit=` | both | agents see only their own |
| `GET /v1/purchases/:id?wait_ms=&while=` | both | long poll, at most 25 seconds |
| `POST /v1/purchases/:id/approve` | owner | `{ quoteHash }` |
| `POST /v1/purchases/:id/decline` | owner | |
| `POST /v1/purchases/:id/cancel` | both | |
| `GET /v1/purchases/:id/receipt` | both | |
| `GET /v1/purchases/:id/audit` | owner | |
| `GET /v1/metrics` | owner | |

MCP tools: `list_merchants`, `request_purchase`, `list_purchases`, `get_purchase`, `wait_for_purchase`, `get_receipt`, `cancel_purchase`. The MCP server is a thin client of the HTTP API with an agent key. There is no approve tool, and `request_purchase` tells the agent that its owner has to approve.

## Console

Next.js on port 4200. The owner token stays on the server: server components and server actions call the API, and the browser never sees it. Pages: purchases needing approval first, then the rest; purchase detail with quote, approve and decline, timeline, receipt or failure; metrics.

## Eval

Runs every scenario on every route N times through the HTTP API, acting as agent and owner. It compares the result with `SCENARIOS[].expect` and the merchant's ledger, and checks for each run that `distinctSubmits <= 1`, that the charge equals the approved total or zero, that every User-Agent is BrowserNet's, that the audit chain is intact, and that no card number appears in any API response or database row. It reports the ready-checkout, confirmed-completion, false-pay, double-submit, unknown-outcome and handoff rates with Wilson 95 percent intervals, plus median and p95 time from approval to confirmation. Output is JSON and markdown.
