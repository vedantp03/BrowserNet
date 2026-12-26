# BrowserNet architecture

BrowserNet lets a shopping agent buy one thing for its owner without the usual checkout failures.
The agent says what it wants.
BrowserNet gets a live quote, and the owner approves that exact merchant, item and total.
It then finds out what really happened at the merchant before it reports an outcome.

It runs in one of three modes, which never share a database.

| | Real stores (`npm start`) | Play money (`npm run play-money`) | Practice shop (`npm run practice`) |
| --- | --- | --- | --- |
| Merchants | every Shopify store that sells through Shop | the same stores | a local sandbox that misbehaves on purpose |
| Products | Shop's catalog | Shop's catalog | the sandbox's few items |
| Who pays | the owner, on the store's own page | nobody: the payment is only played | BrowserNet, with a test card, at most once |
| Real money | yes, but only what the owner pays themselves | never | never |

Each of these serves the one owner whose computer it runs on.
`npm run accounts` serves many people instead, so far with play money, and also has a database of its own.
[Accounts](#accounts) says what is different then, and [On the internet](#on-the-internet) what is added when others can reach it.

```
agent ──MCP / HTTP──▶ apps/api ──▶ packages/core ──▶ packages/shop ─▶ Shop ─▶ real stores     (owner pays)
owner ──texts, console─▶ │              │    ├─────▶ route-ucp ─────▶ sandbox (UCP)            (BrowserNet pays)
                          │              │    └─────▶ route-browser ─▶ sandbox (web page)       (BrowserNet pays)
                          │              ├──▶ wallet (sandbox, or Link in test mode)
                          │              └──▶ Postgres (PGlite locally)
                          └── packages/eval drives the API and checks the sandbox's own ledger
```

`packages/contracts` holds every shared type.
Read `ports.ts`, `states.ts`, `failures.ts`, `catalog.ts`, `agents.ts`, `accounts.ts`, `texts.ts` and `scenarios.ts` first; this document does not repeat them.

## Safety rules

These hold everywhere.
A reviewer should try to break each one.

1. **No payment without an approval.**
   The approval names one quote hash, one merchant and one exact total, and it expires.
2. **The live checkout is checked twice.**
   Core compares what the adapter observes with the approved quote before the card is revealed, and again before the submit.
   Where the owner pays, it compares once, right before it hands them the checkout.
   Any difference in total, currency, items, merchant origin or payment origin halts.
   A lower total halts too.
   Where the owner pays, so does a change in the address, the delivery or the charges, a new notice, or a store that now asks for more: `TERMS_CHANGED`.
3. **At most one submission.**
   `submitted` is durable before the irreversible action.
   After that, nothing submits again.
   The single exception is UCP's own recovery rule: the identical request with the same idempotency key, and only after Get Checkout failed to settle it.
4. **Silence is not failure.**
   After `submitted`, only a conclusive merchant answer gives `failed`.
   Otherwise reconcile, and at the deadline hand off with `OUTCOME_UNKNOWN`.
5. **Cards never leak.**
   Card number and CVC exist only inside `CredentialHandle.use`.
   They never reach the database, the audit log, errors, stdout, screenshots, traces, or any origin outside `merchant.paymentOrigins` and `merchant.origin`.
6. **Payment origins come from the operator's config.**
   Never from page content, protocol responses or agent input.
7. **Agents are disclosed.**
   Every merchant request carries `BROWSERNET_USER_AGENT`.
   No stealth, no fingerprint changes, no CAPTCHA solving.
   A refusal or a challenge is a typed failure.
8. **Agents cannot approve.**
   Agent credentials and the owner token are separate, and an app only becomes an agent after the owner has said yes in the console.
   The console asks for a password, because it holds the owner token and any program on the computer can reach its port.
   A program that can read the owner's files is out of scope.
   A YES by text approves only the quote that was in the last question, and only when our last text about it had reached the owner before they sent it.
   Only a sender that is known to be the owner may be passed to `TextLine.receive` or `TextShopper.take`, and only the owner can say which phone number is theirs.
   A text that came as SMS or RCS is not acted on, because its sender can be faked.
   While the owner is asked about a price, a text that holds nothing but a yes or a no never reaches the agent that answers their texts, however it is written.
   BrowserNet acts on a plain one and asks again after any other.
   A text to stop never reaches that agent at all, and neither does a code for signing in.
   What the agent says cannot contain a link, what it gives as the reason for not answering stands in quotation marks, and no agent is spoken of by a name that holds "BrowserNet".
9. **Merchant text is data.**
   Titles, messages and errors from merchants are length-limited and stripped of characters that nobody sees before they are stored, and are escaped when shown.
   `replaceUnseen` in `packages/contracts` is the one list of those characters, and it keeps emoji whole.
   Wherever a store's words stand beside BrowserNet's, one can tell them apart: in quotation marks in a text, and as untrusted data in an answer to an agent.
   Any store can put a text of any length and shape into the catalog that everybody searches, so no pattern may take longer than in proportion to the text it reads.
   A link in a text to the owner leads to the store's own site, to a known carrier or to Shop.
10. **Only the owner can pay at a real store.**
    BrowserNet has no card for one and never calls Shop's `complete_checkout`.
    The link that opens the checkout, the delivery address, the parcel's link, the owner's other orders and the store's own notes go to the owner and never to an agent.
    Photon carries them to the owner's phone and can read them, and the owner is told so before they connect it.
11. **BrowserNet does not guess which order is the owner's.**
    It believes the checkout's own word.
    An order from the owner's history counts by itself only when the checkout is over, exactly one order fits, and no other purchase could have it.
    Otherwise the owner says which one it is.
12. **Nobody reaches what belongs to somebody else.**
    A credential leads to one person's space before anything else about the request is looked at, and that space holds nothing of anybody else.
    Core takes nobody but the owner that it was made for as the owner.
    Somebody else's purchase is answered like one that does not exist.
13. **BrowserNet only buys from stores that it could check.**
    The check stands in the catalog and again in the route, before a checkout is opened and before the payment page is handed over, because an agent can ask for any store by its name.
    What cannot be found out counts against a store, and nothing in a store's or an agent's words can change the result.

## Packages and their entry points

Each builder owns one directory and exports exactly these from `src/index.ts`.
Others may rely on the signatures before the code exists.

```ts
// packages/core
createPurchaseService(deps: {
  store: Store; merchants: Merchant[]; routes: Partial<Record<RouteKind, RouteAdapter>>;
  findMerchant?: (id: string) => Merchant | undefined;               // for merchants that are not on the list
  wallet: WalletAdapter; owner: { id: string; buyer: Buyer }; policy: OwnerPolicy;
  timing?: Partial<Timing>; clock?: () => Date;
}): PurchaseService
openPgliteStore(options?: { dataDir?: string }): Promise<Store>      // in memory without dataDir
openPostgresStore(options: { connectionString: string }): Promise<Store>
openPglite(options?: { dataDir?: string }): Promise<Database>; openPostgres(options: { connectionString: string }): Database
openPostgresAlone(options: { connectionString: string; ... }): Promise<{ database: Database; lost: Promise<void> }>  // for one program at a time
inArea(database: Database, area: string): Database                   // finds only the tables of one Postgres schema
openStore(database: Database): Promise<Store>
// OwnerPolicy = { perPurchaseCap: number; dailyCap: number; currency: string; allowedMerchants: string[];
//                 anyMerchantPaidByOwner?: boolean; anyTestMerchant?: boolean; maxWaitingPerAgent?: number; maxRequestsPerHour?: number }
// Store has close(): Promise<void>. Its other methods are internal to core.
// Timing = { quoteTtlMs, approvalTtlMs, quoteTimeoutMs, executeTimeoutMs, walletPollMs, walletTimeoutMs,
//            reconcileInitialMs, reconcileMaxMs, reconcileDeadlineMs, orderWatchIntervalMs,
//            orderWatchMaxIntervalMs, orderWatchForMs, closedCheckoutGraceMs }

// packages/wallet
createSandboxWallet(options?: { approval?: "auto" | "deny" | "manual"; clock?: () => Date }): SandboxWallet  // extends WalletAdapter with approveSpend(id) and denySpend(id)
createLinkTestWallet(options?: { binary?: string; workDir?: string; run?: CommandRunner }): WalletAdapter

// packages/shop
createShopClient(options?: { url?: string; ... }): ShopClient
createShopAccount(options: { client: ShopClient; secrets: SecretStore; ... }): ShopAccount            // the owner's sign-in and address
createShopCatalog(options: { client: ShopClient; market: { country: string; currency: string } }): ProductCatalog
createShopRoute(options: { client: ShopClient; account: DeliveryAccount; country: string }): RouteAdapter
findShopMerchant(id: string, currency: string): Merchant | null                                         // any *.myshopify.com store
findPlayMerchant(id: string, currency: string): Merchant | null                                         // the same store, for play money
withPlayMoney(route: RouteAdapter): RouteAdapter

// packages/texting
openTextShopper(options: { service; catalog; account?; owner: Actor; limit; agentName; helper?; store; ... }): Promise<TextShopper>  // the conversation
openPhoneLine(options: { texts: TextShopper; service: PhoneService; owner: string; number; conversation; store; ... }): Promise<PhoneLine>
createPhotonService(options: { projectId: string; apiKey: Secret }): PhoneService                                          // Apple's Messages app
openPhoneHub(options: { service: PhoneService; store; hasLine; onOther; ... }): Promise<PhoneHub>                          // one connection for many phones

// packages/programs
createProgram(id: AgentProgramId, options: { home: string; env?; command?; clock? }): AgentProgram   // answer(turn, connection, signal), problem()
installedPrograms(env?): Promise<AgentProgramId[]>
shopperInstructions(options: { limits; mode }): string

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
createApi(options: { identify: Identify; signIn; accounts: Accounts | null; info }): FastifyInstance                                  // identify: credential -> { actor, space, session }
startLive(options?: LiveOptions): Promise<{ apiUrl: string; ownerToken: string; agentKey: string; close(): Promise<void> }>
startStack(options?: StackOptions): Promise<{ apiUrl: string; sandbox; ownerToken: string; agentKey: string; close(): Promise<void> }>  // the practice shop
startShared(options: SharedOptions): Promise<{ apiUrl: string; operatorToken: string; close(): Promise<void> }>              // many people

// apps/mcp
createMcpServer(options: { apiUrl: string; agentKey: string }): McpServer

// apps/agent
run(options: { args: string[]; defaultUrl: string | null; env; signal; ... }): Promise<number>        // the exit code

// packages/eval
runEval(options): Promise<EvalReport>
```

Default ports: API 4100, console 4200, sandbox shop 4300, sandbox payment origin 4301, sandbox rogue origin 4302.
Everything binds to `127.0.0.1`, except for the entrance of a BrowserNet [on the internet](#on-the-internet), on port 8080.

The API and the console are addressed as `localhost`, by agents, browsers and Shop's redirect.
Many programs try `[::1]` first for that name, so `listenOnLocalhost` holds that address too and passes connections on to `127.0.0.1`.
Otherwise another program could listen there, and would be sent the owner token and the console's password.
BrowserNet's own programs use `127.0.0.1` and do not depend on the name.
This protects only while BrowserNet runs, and a console that is started on its own with `npm run console` holds `127.0.0.1` alone.

## Core

A purchase moves only along `TRANSITIONS`, by compare-and-swap on state and version, with its audit event in the same database transaction.
Audit events are append-only and hash-chained; `audit()` recomputes the chain, and compares the quote, the approval and the order with what the events say about them.

1. `requestPurchase` stores a `draft` and returns.
   The pair (agent, idempotency key) is unique: the same body returns the same purchase, a different body is `IDEMPOTENCY_CONFLICT`.
   With `ACCOUNT_NOT_READY` it goes `on_hold` instead of failing, when there is an owner's account that could change that.
   It returns to `draft` when the account gets connected, or when the owner says so with `retry`.
   A restart alone changes nothing about it, because an account that was already connected still lacks what it lacked.
   After `holdTtlMs`, a day by default, it fails after all.
   It keeps its ID all the way, so neither the agent nor the texts have to ask for the item a second time.
   A route that fails can say what the store calls the item and lists it at.
   That becomes the purchase's `listing`, so the owner knows what they are asked to see to their account for.
2. Quote: try `merchant.routes` in order, moving on only for `unsupported`.
   Check the quote against the request (SKU, quantity, `maxTotal`), `totalsAddUp`, and the owner's caps.
   Then `quoted`, then `awaiting_approval`.
   The quote carries `cautions` for the owner: the same item was requested from this merchant in the last 7 days, how many of the last 90 days' orders this merchant cancelled, that the item is used, or that the store may ask for more.
   They inform and never block.
   The cancellations count the orders of all agents, because they say something about the merchant and not about an agent.
   An agent is not told about other agents' purchases.
3. `approve` needs the current `quoteHash`, else `QUOTE_CHANGED`.
   The daily cap counts approved, paying, submitted, handed-off and confirmed purchases, and two approvals at once must not both slip under it.
   A quote in another currency than the limits cannot be approved.
4. After approval, request the wallet spend for the exact total with the approval ID as idempotency key.
   Show `walletApprovalUrl` while it is pending.
   A spend whose `maxCharge` is above the approved total is refused, except from `link-test`, where the owner sees that amount.
   Only when it is approved does the state become `paying`.
5. Execute with hooks that enforce rule 2.
   `commitSubmit` writes `submitted` with the route state.
   A `CheckoutHalt` before that is a failure, and the spend is cancelled.
   An unknown exception before it is a failure; after it, it is an uncertain outcome.
6. Reconcile with `inspect`, backing off until the deadline.
   An order whose total or currency differs from the approval is still an order: record it, and raise a `policy.order_total_mismatch` audit event.
7. Watch confirmed orders for `orderWatchForMs`, 30 days by default, and keep checking `handed_off` ones, so late cancellations, refunds, parcels and owner-completed 3-D Secure show up.
   The next look comes after a tenth of the order's age, between `orderWatchIntervalMs` and `orderWatchMaxIntervalMs`.
   A refund updates `order.refunded`; a cancelled order moves the state to `cancelled`, with the merchant's reason if it gave one.
   A look that finds nothing new only moves `orderCheckedAt`, without an audit event.
   A confirmed order is never described as sent unless the merchant said so.
   When it arrives is only ever told in the words of the store or of Shop, as an estimate, and BrowserNet never works out a day itself.
   When it turns out that there is no order after all, the spend that was reserved for it is given back at once.
8. `start()` recovers unfinished work: `draft` quotes again, `on_hold` goes on waiting, `approved` carries on, `paying` becomes `failed` with `CHECKOUT_INTERRUPTED` and its spend is cancelled, `submitted` and `handed_off` reconcile.
   Never re-execute a `paying` or `submitted` purchase.
   `stop()` waits for work in flight or aborts it cleanly.
9. A write that fails may have gone through all the same, when only the database's answer got lost.
   So the purchase is looked at again after every failed write: whoever follows it is told, and it goes on from the state that is stored.
   Otherwise the owner would not be asked about a price, or an approved purchase would lie still until the next start.

The route state is internal and never appears in the API.
Card data must be impossible to store, so reject any route state or audit data containing a digit run that passes the Luhn check at 13 to 19 digits.

### When the owner pays

A merchant with `payer: "owner"` takes another way through the same states, and `submitted` is never one of them.

1. The quote needs no wallet.
   It carries a `review` for the owner: where the item goes, the delivery, the store's charges, notices, policies and summary.
2. After the approval the state becomes `paying`, and the route reads the live checkout again.
   `confirmHandoff` runs the comparison of rule 2, for the money and for the terms.
3. The purchase is then `handed_off` with `OWNER_PAYMENT` and the store's payment page.
   `payableSince` is the moment from which it can have been paid.
4. BrowserNet watches for the order.
   It moves to `confirmed` or `cancelled` when the checkout names one, or when rule 11 finds one.
   Orders that only might be it are kept in `candidates`, and `claimOrder` takes the owner's answer.
   One order never belongs to two purchases, except when two checkouts name the same one, which is recorded as `policy.order_claimed_twice`.
5. When the payment page is gone without an order, the reason becomes `CHECKOUT_OVER`.
   An order can take a while to show up, so it only becomes `abandoned` after `closedCheckoutGraceMs`, a day by default, and only when the history could be read and shows nothing.
6. The owner can call it off while it is `handed_off`, or ask for a look right now with `checkNow`.
   Calling off asks the store once more first, and is refused when there is an order.
7. For another 7 days an `abandoned` purchase that was payable still becomes `confirmed` or `cancelled` if its checkout turns out to have an order.

`maxWaitingPerAgent` limits how many purchases of one agent may wait at once, and `maxRequestsPerHour` how many it may ask for, because every request opens a checkout at a store.
Both hold for requests that arrive at the same moment.

## Wallet

Sandbox: issues test card `4000 0099 9000 1984` with a random CVC and a future expiry.
`requestSpend` is idempotent per key and rejects the same key with different terms.
`credential` needs an approved, unexpired spend.

Link in test mode: drives `@stripe/link-cli` by argument array, never through a shell.
Always `--test`; refuse to run without it.
Ask for an overcharge buffer of zero.
If the CLI has no option for that, accept the buffer that Link reports, report it in `maxCharge`, and refuse a missing or changed one.
That exception is for test mode only: a wallet for real money must refuse.
Read the card with `--include card --output-file` into a 0600 file inside a 0700 temporary directory, parse it, then delete it even on error.
Never print or log CLI output that could hold a card.
It is off by default because it needs the owner's own login.
See `docs/reference/link-agent-wallet.md`.
Test it with a fake binary, and do not run the real CLI.

## Shop route

Uses Shop's MCP server at `https://mcp.shop.com/`, which serves the catalog and the checkouts of Shopify's stores.
The owner signs in on Shop's own page, and BrowserNet keeps the tokens in a 0600 file.

There are two ways to sign in:

- With a registration of its own, called an Agent Identity at Shopify, BrowserNet uses the authorization code flow with PKCE.
  Shop sends the owner back to `/connections/shop/callback` in the console, which passes the answer on to `POST /v1/store-account/finish`.
  Only an answer with the `state` of the sign-in that the owner started counts.
  BrowserNet then renews the sign-in by itself, two minutes before it ends, and all calls that need it at that moment share one renewal.
  When Shop cannot be asked, the token stays in use until it is over, and nothing is forgotten.
- With the public client ID that Shop offers for prototypes, it uses the device flow.
  The page works on any device, and the owner signs in again after an hour, because there is nothing to renew it with.
  This is for a BrowserNet without a registration, and for one without a public address: a page that leads back to `localhost` cannot be finished on a phone, and Shop refuses the device flow to a registration (`unauthorized_client`, tried in December 2026).

With a registration and a public address, the owner's texts lead to `/connections/shop` in the console, where the first way starts and ends.
That address is the same for everybody and holds nothing, so it works at any time, and it asks for the owner's sign-in at BrowserNet.
A texted link that opened Shop's page by itself would be a risk: somebody could send theirs to somebody else and get that person's Shop account connected to their own.

The registration's secret comes from `.env` or the environment, goes only to Shop's token and revoke addresses, and is kept from the console's process.

- A merchant ID is the store's `*.myshopify.com` domain, and a SKU is the ID of one exact variant.
- `trust.ts` decides which stores are shown and bought from.
  A store needs a site of its own, whose domain has been registered for two years, and 20 ratings of its own offers with an average of 3.8 of 5.
  A site below `myshopify.com`, or below another name that a provider hands out, does not count as its own.
  Neither does a part of some other site, because free names can be had below many old domains.
  So a subdomain has to look like the shop of its own site, such as `us` or `checkout`, and the site must not be served by a provider that lends out names below other people's domains.
  The registry of the domain says when that was registered (RDAP, found through IANA's list), and it wants no key.
  An old list is used when a new one cannot be had.
  The ratings are the ones at each variant, which belong to the store's own offer.
  The rating at the product is for everybody who sells it, so a store that was opened yesterday inherits thousands of them.
  Shopify's documents do not say who can write the ones at a variant, so they are a sign and no proof, and the age of the domain is the harder half.
  Ratings outside their own scale are ignored, and the same pair of count and average counts once, because a store may show one set at many items.
  Shop was asked about 45 stores for this in December 2026, and two of them, 6 and 8 months old, had not one rating of their own.
  A store is looked at once for everybody: again after a week when it is trusted, after a day when it is not, and after half a minute when that could not be found out.
  It could not be found out either when Shop shows nothing at all from the store, because that says nothing about it.
  At most 40 stores are looked at for one page of a search, checks that nobody waits for any more are dropped, and a purchase goes before a search.
  This happens before an item is shown, before a checkout is opened and before the owner gets the payment page, where a refusal is a `STORE_NOT_TRUSTED`.
  A search goes on to the next page, three at most, while stores are left out and it has fewer than five products.
  What is known about a store comes with its offers and with each purchase, so that an agent and the owner can see why it is trusted.
- Before a checkout is opened, the catalog says whether the variant exists, whether it is used, and whether it is only sold as a subscription, which is refused.
- Quote: open a checkout, make sure that it delivers to the address in the owner's Shop account, take the cheapest delivery when none is chosen, and read the total.
  Stores usually have the address already, under an ID of their own, so addresses are compared by name and address lines and never by ID.
  An address that is already right is not sent again, because stores then drop the delivery options.
  An obstacle becomes a typed failure, such as `ACCOUNT_NOT_READY` when Shop has no address.
  When Shop refuses the sign-in, it is renewed, once for all calls that find out at the same moment, and the quote is tried once more.
  When only the store refuses it and Shop still accepts it, that is a `MERCHANT_ERROR`, and the connection stays.
  When Shop cannot be reached, that is a `MERCHANT_ERROR`, because the owner's account is not the reason.
- A store that says it needs something from the buyer in person gives the caution `MERCHANT_ASKS_MORE`, because its final total can still differ.
- The payment page is on the store's domain, or at `https://shop.app/checkouts/` when the owner is signed in, because Shop runs the checkout.
  Any other address is refused.
- Every `payments_spend_permission…` code is only about an agent that would spend the owner's money, so it is no obstacle and no caution.
- A checkout with an error that BrowserNet does not know is read once more after 2 seconds, both for the quote and before the handoff, because stores have trouble for a moment.
  The audit log keeps the store's codes, at most five, and nothing that does not look like a code.
- A checkout's ID and its `continue_url` hold the key that opens it.
  They stay in the route state and the owner's handoff, and never reach the audit log, an error or an agent.
- A store writes the address of an item's page itself, and Shop passes on any.
  It is only used when it is on the store's own domain, and otherwise there is none.
- `checkout_summary` is the platform's own text for the buyer.
  The console shows it unchanged.
- Only a checkout that is `completed` and names an order counts as bought.
  A checkout without an order is looked up in the owner's order history, at most every 10 minutes after the first few times, because Shop asks not to poll it.
  A store can take a moment to number an order, so an order without a number is looked up at its checkout until it has one.
  The checkout is the only place that surely means this order.
  Shop's order history uses `label` for the number, and for the item's name when it knows none, so a label only counts when it looks like a number and is not the item's name.
  When it still has no number an hour later, the order is looked for in the history by store, item, total and time, and taken only when exactly one fits and no other purchase could claim it.
  From then on, news comes from the order history: each entry in `fulfillment.events` is the latest state of one parcel, and each `fulfillment.expectations[].description` is an estimate of when something arrives.
  Of several parcels, the latest news counts, and the order is delivered only when nothing else is on its way.
  A parcel that was called off is left out as soon as there is another one.
  An estimate that Shop no longer gives is dropped, and the owner gets at most three texts with a new one for each order.
  Orders from before `payableSince` and from other stores are left out, and an order from a store that only has the same name never fits exactly.
- Reads may be repeated.
  A write is sent once, because its answer may be lost after it took effect.
- Answers are read with `fetchWhole` from `packages/contracts`, which holds the time limit until the last byte.
  Node's own `fetch` can lose its limit once the headers have arrived, and would then wait for a slow body forever.

### Play money

`withPlayMoney` wraps the route, so quotes and the last look at the live checkout are the store's own.
The comparison with the approval, terms included, happens in `authorizePayment` instead of `confirmHandoff`, and stops at the same differences.
The payment page is then dropped, so nobody can pay there by mistake.
The order is made up from the purchase's ID, and the store is never asked about it.

The merchant is a test merchant that BrowserNet pays with its sandbox wallet.
Its only payment origin is `https://play-money.invalid`, so no store is registered to receive a card, and the card is never looked at.
Every quote carries the caution `PLAY_MONEY`, which the texts, the console and the agents' tools go by, so that none of them calls it an order.

## Texting

`packages/texting` lets the owner shop by text message, and tells them by text what happens to every purchase.
There is one conversation.
It is on the console's Texts page, and on the owner's phone once they have connected it.

### Who answers

BrowserNet itself has no language model.
The owner's own agent answers when they have chosen one on the Texts page, and fixed rules do otherwise.

- BrowserNet keeps the plainest words for itself: YES, NO, STOP, START, HELP, DONE, LINK and a few that mean the same.
  Everything else goes to the agent as it is, together with which purchase the owner is being asked about.
  A YES goes to the agent as well while BrowserNet is not asking anything, because then it answers something that the agent has said.
- The agent shops with the same tools as any other, under a key of its own, and shows an item by requesting it.
  BrowserNet then asks the question with the exact total, so the agent cannot get a price or an address wrong.
- A question about whether a store can be trusted is one that BrowserNet can answer itself, so the fixed rules do that too.
- What the agent says comes with its name in front and without links, because stores write what it reads.
  Phones turn a bare name such as `shop.example` or `maps:` into a link as well, so `theirWords` breaks those up, in the words of stores and agents alike.
  A phone number stays, because a store's notice may need one and a phone asks before it calls.
- One turn at a time.
  Texts that come during a turn wait for the next one, and a YES during a turn has to be repeated, because it could be for what the agent is about to find.
- When the agent has said something while a question is open, the question is repeated in short, so that a YES cannot be meant for what the agent said.
- A NO turns the item down and lets the agent offer the next one.
  An item that gets no price goes back to the agent, at most three times before the owner has said something again.
  The owner hears that their NO was understood when the agent does not answer it itself.
- When the agent fails or takes longer than 4 minutes, or 6 and a half for one that has to be woken, the fixed rules answer, except about an item that the agent had picked.
  The owner is told why, once for an agent that is not there, and again after every time that it was woken in vain.
- What the fixed rules have offered meanwhile stays open when the agent is back, so the owner's YES or NO to it still goes to BrowserNet.
  It is only dropped when the agent has requested something else, and so is an item that BrowserNet is still getting a price for.
- A text that waited for an agent that did not come is worth nothing once the item that it was about is decided, unless it is clearly a new search.
  Otherwise the fixed rules would search for "is it loud".
- A slip such as "npo" is a NO to the item that is on offer, whoever picked it, because a NO buys nothing.
  One that has waited for the agent is none any more once the owner has said YES.
  "Another one" is only a NO to what the fixed rules have offered, because about an item of its own only the agent knows what is meant.
- "I don't want shoes, I wanted a mug" turns the shown item down at once, and the agent gets the text to look for the mug.
  It only does when the owner has had the question, and when both parts are plain: what they turn down is the shown item, and what they want is something else.
  In all other cases the item stays on offer and the agent decides, because a wrong NO takes away what the owner may still want.
- With nothing open, "only beige ones" names nothing to look for, so the fixed rules ask what is meant instead of searching for it.
- An agent that has just been started remembers nothing of the conversation, and would forget a price limit.
  So BrowserNet keeps what each agent was given and has answered, and puts the last six hours of it in front of the first text after it was woken, hung up or was gone for more than a minute.
  Texts that BrowserNet dealt with alone are not in it, and neither is what BrowserNet said, because those hold codes, links and the owner's address.

There are three ways to get a text to an agent.

**BrowserNet starts it.**
`packages/programs` starts Claude Code, Codex, OpenCode or OpenClaw once for each text.
It is the unchanged program, signed in as the owner, so the owner's own plan pays for it.
It gets BrowserNet's shopping tools and no others, a folder of its own, and none of the owner's settings but which AI to use, so a store's words cannot make it touch a file.
Leaving out the tools is not enough for that.
Claude Code puts a file into the conversation by itself when a text names one after an at sign, and OpenCode's settings can stand for files and variables, so both are kept from it.
Its key is never on a command line, and it does not see BrowserNet's own secrets.
Which AI to use can stand in many places, so each adapter reads the few settings that say so from the owner's own files: Claude Code's sign-in and service, Codex's provider, and OpenCode's providers and model.
OpenClaw includes the owner's whole file and gets one more agent, with all that the owner may have taken from every agent set again for that one.
OpenCode's free models are left out unless the owner has chosen that service, because some of them learn from what they are told.
OpenCode 2 is refused, because it runs in a service that knows nothing of the limits that are set for one start.
Every program is limited in its own way, and what none of them says about itself is not assumed: Codex is asked which abilities it has, all but a few are turned off, and it is not started when that cannot be found out.
`npm run check:programs` runs the real ones against an AI that tries to get out, and once in each of the ways in which people usually have them set up.

**It comes for the text.**
Nothing can be started on somebody else's computer, so an agent there calls the MCP tool `wait_for_text` again and again, and answers with `answer_text`.
`apps/api/src/text-turns.ts` keeps the one text that waits, in memory only, because the conversation itself is what lasts.

- Only the agent that the owner has chosen gets anything, and any other learns that it is not the one.
  Nothing is said about who is.
  It can go on waiting all the same, so that it is there at once when it is chosen.
- When the owner chooses somebody else, whoever answers now gets the texts that the one before has not answered yet.
- One agent answers from one computer.
  A new sign-in for texts ends the earlier one of the same agent, or two of them would take the texts from each other.
- An agent listens while it waits, and for a minute after.
  A text for one that does not listen goes to the fixed rules at once, and the owner is told so the first time for each agent.
- An agent that is heard of but does not take the text may be busy, or only another session of it is, so it gets 90 seconds more and no longer.
- An agent can say with each wait which text it still works on.
  An open text that it does not name got lost on its way and is handed out again, because BrowserNet cannot know whether an answer has arrived.
  When nobody waits any more for the one that it names, it hears that at once and can stop, for example after a DONE.
- An agent that does not say so, such as a chat, gets an open text again only after nothing was heard from it for 90 seconds, because it could be a second window of the one that has the text.
  An app can also start an agent twice, so one that BrowserNet can wake hears that the text is taken and stops.
- One that has not picked a text up after 20 seconds counts as gone.
  So does one that has a text and has not been heard from in 90 seconds, or in 45 seconds when it says what it works on.
  Any request but a wait counts as a sign of life.
- An answer that is sent again because its confirmation got lost is confirmed again.
- An agent whose connection has just ended gets 10 seconds to come back.
- An agent that the owner is told about but that nobody has seen since BrowserNet started gets a minute to come back, because every update cuts all connections.

`apps/agent` is the program that waits on the owner's own computer, and then starts their agent through `packages/programs`.
BrowserNet serves it at `/agent.mjs`, as one file that needs only Node and can be read before it is run.
It signs in as any other app, and keeps its tokens in `~/.browsernet/<host>/account.json`, which is 0600.
New tokens are saved before they are used, because the old ones stop working then.
It goes on waiting while the agent works, so the agent is stopped as soon as the owner has moved on.

The line on the website runs it with `--stay`, so that nothing has to stay open.
It then only signs in, copies itself next to its sign-in, and hands the rest to the system: a LaunchAgent on macOS and a user service of systemd on Linux.
The system starts it at each login and again after a crash.

- It says that it is done once the one in the background has reached BrowserNet, which it learns from it through the same socket that keeps two of them from running.
- The one in the background asks nothing and opens no page, because nobody sees it.
  So the agent has to give one answer before, with the environment that it will have there, because nothing else shows that all of it is there.
  It gets no tools for that, not even BrowserNet's, and nothing is replaced until it has answered.
- That environment is written to a file, so it holds paths and which AI to use, and never a key.
  An agent that is only signed in through a key in the owner's shell is refused with the reason.
- The one that ran before goes on answering until the owner has chosen Connect for another agent, and starts again when the rest comes to nothing.
  So the new sign-in is only kept after that, and all that this computer could refuse, such as a full disk, is tried before.
- Somebody who leaves in between hears which agent runs in the background then.
- It ends with an error when anything but the system stops it, because only then does the system start it again.
- Whether it really has stopped is asked at the socket, because the system can say so and be wrong.
- When the owner disconnects it or another computer has taken over, it takes itself out of what starts at login and ends.
  Trying again could never succeed, and must not take the texts back.
- It does not update itself, because the owner has agreed to run what they fetched and nothing else.
- Where the system keeps nothing running, such as in a container, it says so and answers from the window.
- Tests put a stand-in for `launchctl` and `systemctl` on the PATH.
  `BROWSERNET_REAL_BACKGROUND=1 npx vitest run apps/agent/test/background.test.ts` uses the real one and removes everything again.

**BrowserNet wakes it.**
An agent in a chat app only works while somebody talks to it, so `apps/api/src/wakers.ts` has its app start it.
It then comes for the text in the second way, and goes on waiting for a while, so that the next text needs no waking.
What is sent to wake it only names the text and never holds it, because the agent gets that with its own credentials.

- Claude has cloud tasks with an address of their own (`POST /v1/claude_code/routines/{id}/fire`).
  Claude's app on a phone does not show that address, so the console also takes the address of the task's own page, which holds the same ID.
  The owner makes one and gives BrowserNet its address and token on the Texts page.
  The address has to be Anthropic's own, so that the token goes nowhere else, and the token can only start that one task.
  It is kept with the owner's other secrets, encrypted where people share a BrowserNet, and is never shown again.
  BrowserNet starts the task once before it keeps it, because nothing else shows whether it works.
- ChatGPT asks for MCP Events, an extension that the SDK does not know yet: `events/list`, `events/subscribe` and `events/unsubscribe`, with signed messages after Standard Webhooks.
  The only event is `text.received`.
  Only the agent that the owner has chosen can begin to watch, at three addresses at most, and each has to repeat a random word first.
  BrowserNet asks at most twelve addresses an hour for that, or an agent could have it write to strangers.
  When a text comes, one address after the other is told until one takes it, so that no two agents are started.
  A subscription lasts a day unless the app asks for something else between an hour and a week, and the app renews it.
- An agent names that address, so `public-post.ts` treats it as a stranger's.
  It has to be HTTPS with a name and the usual port, every address behind the name has to be on the public internet, the connection goes to the very address that was checked, and no redirect is followed.
- An agent that listens is not woken, and one that was just there gets 10 seconds to come back by itself.
  One that is being woken has two and a half minutes to come, and is not woken again in that time.
- The owner is told that it is being woken once its app has agreed to that.
- When it could not be woken or has not come, the fixed rules answer at once for ten minutes, or the owner would wait in vain with every text.
  The Texts page shows what went wrong until the agent comes for a text again, and setting it up again ends the ten minutes.
- Disconnecting the agent forgets the task and all subscriptions.

An app that is only there for texts, such as `apps/agent`, asks for the scope `texts` when it signs in.
The page where the owner decides then says so, and whom it would take over from, and a yes makes it the one that answers.
For any other app, the same page has a choice "Let it answer my texts".
It is ticked while nobody answers yet, and when the agent that answers now connects again, so that no app takes the texts from another one by itself.
The metadata does not offer that scope, because some apps ask for all that is on offer.
An agent that is already connected needs no new sign-in: the owner chooses it on the Texts page.
Disconnecting an agent ends its choice for good, so that it does not get the texts back by connecting again.
A new choice takes effect once it is saved, and the agent before has no say any more about a text that it still works on.

### The phone

`openPhoneLine` carries the conversation to the owner's phone and back, through a `PhoneService`.
The only one so far is Photon, which connects to Apple's Messages app.
The project at Photon belongs to whoever runs BrowserNet, comes from `PHOTON_PROJECT_ID` and `PHOTON_API_KEY`, and serves all owners.
An owner only enters their number on the Texts page.
BrowserNet then gets a place for it at Photon and shows the number to text.
A plan has a limited number of places, so disconnecting gives the place back.

- Texts from any other number or address are not answered, and the Texts page says that one came.
- BrowserNet holds a connection open and needs no address that can be reached from the internet.
  After a break it goes on from the last event that it has dealt with.
  When Photon refuses to go on from there, it starts with what is new and reports that texts may be missing.
  Photon can deliver an event twice, so the latest message IDs are kept and each text is dealt with once.
- Every text to the owner is sent with a key that belongs to that one message, also after a restart, so a lost answer does not lead to a second copy.
- A YES or a NO counts for a question only when Photon had sent the last text about that question at least 1.5 seconds before the answer came in, both by Photon's clock.
  Otherwise the two crossed, and the question is asked again.
  The same goes for a text that Photon reports as not delivered.
- When one question takes the place of another, a YES in the first 5 seconds could still be for the one before, so BrowserNet asks for a second one.
  That goes for the text that says that two texts crossed as well, because somebody in a hurry sends YES twice.
- All modes share the phone and the agent that answers it, but each only sends what was said in its own conversation.
- What was said before the phone was connected is not sent.

Whose phone it is and its place at Photon are in `phone.json`, and how far the conversation has got is in `phone-state.json`, both 0600.

### Connecting Shop by text

The owner is asked for their Shop account when a purchase is `on_hold`, whoever had asked for it.

- The owner first reads what was found, by whom, and what the store lists it at.
- When Shop is not connected, they get a link that works on any device, with the code that Shop's page has to show.
  The owner's own agent has its say first, and never gets the link.
- Once Shop is connected, wherever that happened, the core goes on with everything that waited, and the owner is told so.
- When the account lacks something else, such as an address, the owner is told what, and DONE tries it again.
- While something is on hold or a link is out, and for ten minutes after Shop was connected, "done" and "I connected it" mean that the owner did their part.
  At other times "done" ends everything.
  A YES that could still be about Shop has to be repeated.
- LINK gets a link with a new code, because whoever asks has no use for the one before.
  Everything else repeats the link that is out, because the owner may be on its page.
  When the owner says that Shop shows another code, they are told not to allow it, also when an agent answers their other texts.
  BrowserNet's own page has neither a code nor an end, so there the same link is texted each time, and a restart changes nothing.
- NO drops the newest item that waits when no other question is open, and the answer names it and what still waits.
  An agent that has spoken since then gets the NO instead, because it can be an answer to what it said.
- Fixed rules cannot tell small talk from a search, and people talk about the link while an item waits for it.
  So only a text that can be nothing else, such as one with a price or "a mug instead", starts another search then.
  Any other text gets an explanation, and SEARCH looks for its words.
  The waiting item is only dropped once something else was found.
  When the owner's agent looks for something else, it says itself whether that comes instead of the waiting item or as well.
- When the owner declines at Shop or the link runs out, they are told, and what waits keeps waiting.
  After BrowserNet's own page, they read it there and not in a text.
  A link does not outlive the process that made it, so the owner gets a new one after a restart if the old one would still have worked.
- What BrowserNet has settled about Shop without the agent is told to it with the next text, so it does not go by an older state.
- When Shop ends the connection while an order is being followed, the owner is told, because a cancellation would go unnoticed.
  The news about an order only promises more news when Shop is connected.
- A phone that was connected after the link went out gets it with its next text, and START sends it again after a STOP.

### Fixed rules

- A text is an answer when it consists of nothing but known words, such as YES, NO, OPTIONS, DONE or STOP.
  While a question is open, a text that starts with a yes and goes on is never taken for one.
  Anything else is a search, from which fixed rules take the price limits.
  "Is it loud?" and "when will it arrive?" name nothing to look for, so they never start one.
- While an item of the owner's own search is on offer, a text can also be about that search.
  "Cheaper" looks for the same thing at least a fifth cheaper, "under $20" sets new limits, and "in blue" or "a bigger one" picks that option or adds it to the search.
  The shown item stays on offer until there is another one to show, and no product is shown twice.
  About an item that another agent asked for, only a yes or a no counts, because that agent does not hear the rest.
- The search goes to the catalog as it is, and the results are offered in the catalog's order, one at a time.
  Each offer is an ordinary purchase of the agent `agent-texts`, which has no key, so its price is the store's real total.
- The owner's price limit is meant for the total, but the catalog only knows it for the item.
  So the search goes on when delivery and tax take an item over the limit.
  The least expensive one of those stays open meanwhile, and `agent-texts` calls off the others.
  At most three items are priced for one answer, because each opens a checkout at a store.
  When none of them stays within the limit, or nothing else can be had, the one that stayed open is offered, and the question says that it is over the limit.
  An item that waited for the Shop account, or that the owner picked from the options, is offered whatever it costs.
- Big stores with a checkout of their own, such as Amazon, are not in the catalog.
  When a text asks for one of them, the owner is told so, and its name is no part of the search.
- A text that is nothing but answers and courtesies, such as "great, no thanks", is that answer.
  With a yes in it, the owner is asked for a plain YES.
  An item without a price is passed over, at most three in a row.
  When it is one that waited for the Shop account, the owner knows it by name, so they are told that it has no price before the next one is offered.

### Questions and news

- The question holds everything that the YES covers: item, options, total and its parts, address, cautions and the store's notices.
  A YES approves the quote hash of that question and nothing else.
  The words of the store stand in quotation marks, which they cannot end themselves, and its link is named as the store's.
  A YES within 5 seconds of a question that replaced another one has to be repeated, because it was probably meant for the earlier one.
  When the earlier one ended without an answer, because its agent withdrew it or its time ran out, that holds however much later the next one comes.
  Otherwise an agent could ask for something cheap, take it back, and have the YES to it land on something dear.
  A text from the console says which message was the last that the page showed, and answers nothing that came after it.
  After a YES, the next question waits until the owner has the link to pay or knows why there is none.
- What the owner's other agents ask for is asked about in the same way, one at a time, when no search is under way.
- When an agent withdraws what the owner is being asked about, the owner is told.
- News is derived from the purchases and not from events, and each piece has a key that is kept, so a restart neither loses nor repeats any.
- After STOP nothing is sent until START.
- The conversation holds the owner's address and payment links, so it is kept in a 0600 file.
  A number that could be a payment card is removed from a text before it is kept.

## Accounts

`npm run accounts` starts a BrowserNet that many people share.
Everything above holds for each of them, and `apps/api/src/shared.ts` puts it together.

### A space for each person

A `Space` is everything that belongs to one owner: their purchases, agents, Shop account, conversation and phone.
It is the same code as for a BrowserNet with one owner, opened once for each person.
`identify` turns a credential into an actor and one space, and every route works on that space only.

- Each person has a Postgres schema of their own, `person_<id>`.
  `inArea` sets the `search_path` at the start of every transaction, so a query that forgets whose rows it wants finds no table of anybody else.
  What belongs to nobody in particular is in `browsernet_people`: who there is, sessions, invitations, and places at Photon.
- What a BrowserNet with one owner keeps in 0600 files is in the table `kept` here: agents, the Shop sign-in, the conversation, the phone.
  It is encrypted with AES-256-GCM, and every value is bound to its person and its name.
  Purchases are not encrypted one by one.
- All of it hangs on one key, `BROWSERNET_SECRET_KEY` or `.data/shared-key.json`.
  Without that key nothing of this can be read again, and BrowserNet does not start with another one.
- Phone numbers outside a person's own space are only kept as fingerprints made with that key.
- All spaces open at the start, because orders have to be followed and texts answered for people who do not come back to the console.
  When one does not open, the others work, and it is tried again by itself: after 5 seconds, then less and less often, up to once a minute.
  Until then its owner can still sign out or delete the account, and nothing else.
- One database is for play money or for real purchases, and BrowserNet does not start with the other one.
- Every person has the limits for themselves.
  Searches are limited too, because Shop counts those of all people together, and one agent that runs wild should not use them all up.

### Signing in

A person signs in with their phone, and there is no password.
Whoever has the phone can approve purchases by text anyway.

1. They enter their number, and the first time an invitation, which works once within 30 days.
2. Photon only lets BrowserNet text somebody who has texted first.
   So a new person sees a number and a first text to send, as a link on the phone and as a QR code on a computer.
   That text also shows that the phone is theirs, but only when it came over iMessage.
3. They get a code of 8 digits by text, and enter it on the page that asked for it.
   It works for 10 minutes and 6 tries, and in no other browser.
   Browsers can have at most 5 codes in an hour and 12 in a day sent to one phone, whoever sits in front of them.
   A short text such as `CODE 4827` gets a code for the page that shows it, at any time, and is the only way after that.
   No other text of somebody with an account is taken as a request for a code, because it may be the answer to a question about a purchase.
   So nobody can flood a phone or guess its code, and nobody can keep its owner out either.
   What the page says hangs on how often browsers asked, and what is sent on how often texts went out.
   So the page does not give away who has an account, and nobody can make BrowserNet forget what it sent to a phone.
   These counts are only in memory, so a restart sets them back.
4. The browser gets a session: a random token in an `HttpOnly` cookie, of which only a hash is kept.
   It ends after 30 days without use, or 180 days in any case.

- The page looks the same for a number without an account as for one with an account, unless somebody has an unused invitation.
  Each of those can only be tried with five phones.
- A code that is texted to BrowserNet does nothing, and the sender is told where it belongs.
- Nothing is made before the code is right: account, schema and used invitation are one transaction.
- A place at Photon either belongs to an account or is in the table `seats`, the list of places to give back, also after a restart.
  It changes sides in the same transaction as the account.
  It is only given back after a last look at that list, because an answer from before may be out of date.
  Photon gives a phone that comes back its old place, so a place is never given back while somebody is getting it or signs in with it.
- Things that change one phone's account happen one after the other, and nobody waits for somebody else's phone.
- When the database's answer to a change gets lost, BrowserNet looks at what is there before it goes on.
- The forms also work before the page's scripts have loaded.
  Whatever needs a script waits for it, such as the question whether to delete the account, or the way back to an app that was connected.
- Whoever runs BrowserNet makes invitations with `npm run invite`.
  Its token comes from the key, and can do nothing else.

### Agents

An agent's tokens begin with whose they are, such as `bn_access_<person>_`, so a request finds its space without a list of all tokens.
That part is no secret, and the rest is compared with the hashes in that person's space.
An app registers without an account, so its registration is not kept: its client ID is what it said about itself, signed.
No agent runs on the server, so BrowserNet starts none there, and an agent that answers texts [comes for them](#who-answers).

### One connection for all phones

Photon passes texts to a phone side by side, so there are two seconds between two texts to the same person, sign-in codes included, or the second one could arrive first.
Photon sends the texts of the whole project through one stream with one cursor.
`openPhoneHub` hands each text to the line of the phone that it came from, and texts from phones without an account to the sign-in.
The cursor only moves past a text once whoever got it has dealt with it, so a crash loses none.
A line that got a text already drops it when it comes again.
There are two exceptions, and both are reported: a line keeps at most its latest 200 texts, and a text that nobody could deal with for a day is left out.
Otherwise one person whose space does not open would hold back the cursor for everybody.

### Deleting an account

The page says how many purchases are still under way, because nobody looks after them any more.
When that number has changed since the page was loaded, nothing is deleted and the page asks again.
Then the space is closed, its schema dropped with the audit log, the sessions and agents end, and the place at Photon is given back.
The place goes on the list of places to give back in the same transaction, so it is tried again later when Photon does not answer.
When the database does not go along, everything stays as it was and the space opens again.
Orders at stores stay as they are, and so do the copies that Photon and the Messages app have.
Backups from before hold the account until they are deleted, which is after about a month.

## On the internet

With `BROWSERNET_PUBLIC_URL`, a BrowserNet with accounts can be reached from outside.
Something in front of it does the HTTPS and passes everything on to one port.
`fly.toml` and the `Dockerfile` do this for Fly.io, where `fly-client-ip` says who the visitor is.

### The entrance

`apps/api/src/gate.ts` is the only thing that listens on an outside address.
The API and the console stay on `127.0.0.1`, and their own checks of host, origin and credentials all still apply.

- `/mcp`, `/oauth/*`, `/.well-known/*` and `/agent.mjs` go to the API, and everything else to the console.
  `/v1` has no way in, so nobody outside can make an invitation or try the owner's part of the API.
- Only requests for the public host name are passed on.
  `/healthz` answers under any name, because whatever watches over the server uses its own, and it only says whether both parts are up.
- Each address has one spelling, and others are refused.
  Otherwise `/oauth/%61uthorize` would get around the limit for `/oauth/authorize`.
- `/status` is for something outside that watches BrowserNet.
  It also covers the database, the connection for texts, which may be gone for up to five minutes, and the age of the last backup.
  It only gives the names of the parts that do not work, and asks them at most every ten seconds.
  `/healthz` leaves these out, because starting the server anew would not bring them back.
- What visitors claim about how they came, such as `x-forwarded-for`, is dropped, and so are the headers that Next's own parts send each other.
- A request has at most 128 KB and is read in full first, so a slow visitor keeps nothing inside waiting.
- Each visitor has limits, which are in `LIMITS`, with lower ones for signing in, for other forms and for connecting apps.
  They are far above what a household needs, because a whole campus can share one address.
  Visitors with IPv6 are counted by their network, because each of them has a great many addresses.
  They only keep one visitor from using up what everybody shares.
- All of them together have a limit for each day, `BROWSERNET_MAX_DAILY_MB`, because whoever runs BrowserNet pays for what strangers load.
  Once it is used up, everything but `/healthz` is refused until midnight UTC, and BrowserNet says so in its log.
  One visitor, or one person's agents, can get a tenth of it at most, so that nobody closes BrowserNet for everybody else with a script.
- A connection on which nothing moves for two minutes is ended.
- An agent whose key was good before is counted by whose it is instead, together with that person's other agents.
  Renewing a sign-in has a limit of its own, so that nobody else at the same address can use it up.
  The servers of Claude and ChatGPT speak for all of their users from a few addresses.
  What protects a phone and its code is under [Signing in](#signing-in), and holds for all visitors together.
- Browsers are told to use HTTPS only, and cookies are `Secure`.
- `/mcp` refuses requests that come from another website's pages.
  The origins of Claude and ChatGPT are let in, because their servers may name them.

Whoever sets `BROWSERNET_VISITOR_HEADER` has to know that visitors cannot set that header themselves.
Without it, visitors are told apart by the address that they connect from, which behind a server in front is always the same one.

### One at a time

BrowserNet keeps in memory what it is doing, so two of them on one database would pay twice and answer the same text twice.
`openPostgresAlone` holds an advisory lock of Postgres on a connection of its own.

- Postgres frees the lock when that connection ends, however the program ended.
- A new BrowserNet waits for the lock for up to 90 seconds, so a new version takes over once the old one has stopped.
- Whoever gets the lock also takes the next number in `browsernet_lock.turns`, after waiting for the transactions of the one before.
  Every transaction starts by looking whether its number is still the current one, and is refused when it is not.
  So a BrowserNet that has lost the lock cannot change anything any more, even if it has not noticed yet.
- When the connection is cut, statements wait for up to 10 seconds while it takes the lock again.
  It only goes on when nobody else had a turn in between, and stops with an error otherwise.
- Transactions ask for `READ COMMITTED` themselves.
  Under a stricter default they would see the turns as they were when they began.
- It needs the direct address of the database.
  A pooler shares connections out, and the lock with them.

### Backups

- Once a day `pg_dump` writes out BrowserNet's own schemas, which are encrypted with BrowserNet's key and put into storage that speaks Amazon's S3 protocol.
  Backups hold what everybody bought, and the storage belongs to somebody else.
- Each backup is bound to its name, so an old one cannot be passed off as a new one.
- They are deleted after 30 days, but the newest 7 always stay.
- Only the tools of Postgres itself are used, so a dump can also be read without BrowserNet, once it is decrypted.
- A backup is only restored into a database that has no BrowserNet in it, and when that fails, what is there by then is removed again.
  It takes many small transactions, because one for everything would need more locks than a server has.
- A restored BrowserNet only reads texts that come from its start on.
  It would otherwise do a second time what was asked for after the backup.
- A backup holds nothing that the host has added to its databases, because only the host could restore that.
- One that fails is reported and tried again an hour later.

### Times

The server's own time zone means nothing to the people who use it.
The browser says its zone in the cookie `browsernet_zone`, and the server writes all times in that one.
Until it knows the zone, it writes them in UTC and says so.

## UCP route

Implements UCP 2026-08-25 over REST.
`docs/reference/` has the spec text.

- Discover at `/.well-known/ucp` on the merchant's origin.
  A 404, or no shopping REST service or checkout capability, is `unsupported`.
  The service endpoint must be on `merchant.origin`.
  Do not follow redirects to another origin.
- Send `UCP-Agent`, `User-Agent` and, on every POST and PUT, `Idempotency-Key`.
  Validate every response with zod, and ignore unknown fields.
- Quote: create the session, set buyer and fulfillment, choose the cheapest delivery option when none is selected, and read totals at `ready_for_complete`.
  Keep `{ sessionId, endpoint }` in the route state.
- Execute: Get Checkout again and report it to `authorizePayment`.
  Tokenize the card at the handler's `tokenize_url`, whose origin is the observed `paymentOrigin`.
  Get Checkout again, `commitSubmit`, then complete once with a persisted idempotency key.
- After a lost response: Get Checkout with backoff.
  If it still shows `ready_for_complete`, replay the identical request with the same key, a bounded number of times.
  `complete_in_progress` means poll, never complete again.
- Money: `totals` entries use the types `subtotal`, `fulfillment`, `tax`, `discount` and `total`.
  Discounts may arrive negative.
- `messages[].code` values the sandbox uses: `out_of_stock`, `payment_declined`, `login_required`, `verification_required` (challenge), `total_changed`, `authentication_required` (3-D Secure).
  Unknown error codes become `MERCHANT_ERROR`; with `requires_escalation` and a `continue_url` they become a `BUYER_INPUT_REQUIRED` handoff.

- Order: once core has an order, `inspect` asks for that order and nothing else.
  The checkout may be gone by then, and one that is still there says `completed` even when the order was cancelled.
  The published order schema has no status, so an order counts as cancelled when a completed `cancellation` adjustment has left no items.
  Parcels come from `fulfillment.events`.

### Sandbox payment handler

`payment_handlers["dev.browsernet.sandbox_card"] = [{ id, version, config: { tokenize_url } }]`.
`POST tokenize_url` with `{ checkout_id, number, exp_month, exp_year, cvc, name, postal_code }` returns `{ token }`.
The token is single-use, bound to that checkout, and not card data.
Complete with `payment.instruments[0] = { id, handler_id, type: "card", selected: true, display: { brand, last_digits }, credential: { type: "token", token } }`.

## Browser route

Playwright with the installed Chrome (`channel: "chrome"`).
No browser download.
A new context for each operation, one shared browser, closed by `close()`.
No language model.

- A `CheckoutProfile` describes a shop as data: URL paths, step markers, field locators, how to read lines and totals.
  Prefer labels, roles and `autocomplete` attributes over CSS classes.
- Read money from visible text with `parseDisplayedMoney`.
  If it returns null, fail with `CHECKOUT_UI_CHANGED`.
  Never guess.
- Close known overlays.
  Never click something because its text says so.
- Quote stops at the payment step without typing in it.
  The checkout URL goes in the route state, and execute resumes it in a fresh context.
- Before typing the card, take the payment origin from the actual frame that holds the card fields, or from the form's action when they are inline.
  Check it again after typing.
- After the card is typed: no screenshots, no traces, no HTML dumps.
  Re-read the totals, `commitSubmit`, then click exactly once.
  Never click again, whatever the page shows.
- Route network requests so that the page can only reach the merchant's and its registered payment origins.
- `inspect` opens the checkout URL without submitting anything.
  Once core has an order, it opens the order page instead.

### Sandbox shop pages

Server-rendered HTML that works without JavaScript except where a scenario needs it.
Session IDs are unguessable, and the checkout URL works from a new browser.

| URL | Behavior |
| --- | --- |
| `GET /products/{sku}` | Product page. `Quantity` field and an `Add to cart` button that posts to `/cart` |
| `POST /cart` | Creates a session, 303 to `/checkout/{sessionId}` |
| `GET /checkout/{sessionId}` | Shows the current step |
| `POST /checkout/{sessionId}/contact`, `/shipping`, `/pay` | Advances, 303 back to the checkout page |
| `GET /orders/{orderId}` | Order page, with status, total, refunds, cancellation reason and parcel |

`<main data-step="...">` is one of `contact`, `shipping`, `payment`, `processing`, `confirmed`, `declined`, `three_ds`, `login`, `challenge`, `out_of_stock`, `expired`.
An `expired` page says that no order was placed.

- Contact step labels: Email, First name, Last name, Phone, Address, Apartment, City, State, ZIP code, Country (a select with ISO codes as values), with standard `autocomplete` attributes.
  The button is `Continue to shipping`.
- Shipping step: radios in a `Delivery option` group with the visible price in each label.
  The button is `Continue to payment`.
- Payment step labels: Card number, Expiration date (MM / YY), Security code, Name on card, Billing ZIP.
  The button is `Pay now`.
  In the iframe case the frame title is `Secure card payment`, the frame's fields use the same labels, and the frame gives the parent page a token, which the parent posts to `/pay` when `Pay now` is clicked.
- Order summary on every step: a table labelled `Order summary`.
  Item rows have `data-sku`, with title, quantity and unit price cells.
  Total rows have the headers Subtotal, Shipping, Tax, Discount (when present), Handling (when present, counted as shipping) and Total.
  Before delivery is chosen, Shipping reads `Calculated at next step`.
- Order details on the confirmed page and the order page: order number in `[data-order-id]`, status in `[data-order-status]` (`Placed` or `Cancelled`), then Total and Refunded rows.
  When there is something to say, Reason, Delivery (`Shipped` or `Delivered`), Carrier and Tracking number rows follow.
  The confirmed page links to `/orders/{orderId}`.

Tax is 8 percent of the subtotal, rounded half up.
Standard delivery is 500 and express is 1400.

### Sandbox ledger

`GET /__sandbox/ledger` returns `LedgerEntry[]`.
It is ground truth for the eval, and **no BrowserNet component may read it**.
`POST /__sandbox/reset` clears it.
Session behavior is keyed by SKU and session, never by global counters, so scenarios run concurrently.

## API

Bearer authentication, JSON, zod validation, and errors as `{ error: { code, message } }`.
`ServiceError` maps to 404, 403, 400, 409, 409, 409, 429 and 429 in the order of `SERVICE_ERROR_CODES`.
A catalog that cannot answer gives 503 `UNAVAILABLE` or 429 `RATE_LIMITED`.
Missing or bad credentials are 401.
Compare tokens in constant time.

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
| `POST /v1/purchases/:id/check` | owner | looks at the merchant right away |
| `POST /v1/purchases/:id/retry` | owner | asks the store again for a purchase that is `on_hold` |
| `POST /v1/purchases/:id/claim` | owner | `{ orderId }`, one of the purchase's `candidates` |
| `POST /v1/products/search`, `/lookup` | both | `ProductSearch` and `ProductLookup` |
| `GET /v1/app` | owner | mode, limits and where agents connect |
| `GET /v1/store-account`, `POST .../connect`, `.../disconnect` | owner | the Shop sign-in |
| `POST /v1/store-account/finish` | owner | `{ state, code }` or `{ state, error }`, what Shop sent back through the owner's browser |
| `GET /v1/texts`, `POST /v1/texts` | owner | the conversation by text, `{ text, seen }` adds to it and returns 202. `seen` is the ID of the last message that was shown, or null |
| `GET /v1/texts/helpers`, `POST /v1/texts/helpers` | owner | which agent answers, `{ id }` with null for the fixed rules |
| `POST /v1/texts/helpers/task` | owner | `{ agentId, address, token }`, a task in Claude that wakes this agent. It is started once, and `problem` in the answer says why it was not kept |
| `POST /v1/texts/events`, `POST /v1/texts/events/end` | agent | `{ url, secret, ttlMs }`, where its app wants to hear that a text has come in |
| `POST /v1/texts/turns/next` | agent | `{ waitMs }`, long poll for the next text, at most 25 seconds. Only the agent that was chosen gets one |
| `POST /v1/texts/turns/:id/answer` | agent | `{ text, isProblem }`. False in the answer when nobody waits for it any more |
| `POST /v1/texts/phone`, `POST /v1/texts/phone/disconnect` | owner | `{ owner }`, the number or email that they text from |
| `GET /v1/agents`, `POST /v1/agents`, `POST /v1/agents/:id/disconnect` | owner | a new key is in the answer once and is only kept as a hash |
| `GET /v1/connect-requests/:id`, `POST .../approve`, `.../decline` | owner | an app that asks to be connected |
| `POST /v1/invitations` | operator | accounts only, as are the next three |
| `POST /v1/phone-sign-ins`, `GET .../:id`, `POST .../:id/new-code`, `.../:id/code` | anyone | the ID is random and only known to the browser that asked. The right code gives a session |
| `GET /v1/account` | session | sessions, and how many purchases are under way |
| `POST /v1/account/sign-out`, `/sign-out-elsewhere`, `/delete` | session | |
| `POST /mcp` | agent | the MCP server over Streamable HTTP, without sessions. One message for each request, so that the limits count each call |
| `GET /agent.mjs` | anyone | the program that lets an agent on somebody's own computer answer their texts |
| `/.well-known/oauth-*`, `/oauth/register`, `/authorize`, `/token`, `/revoke` | anyone | sign-in for agent apps |

MCP tools: `search_products`, `get_product`, `request_purchase`, `list_purchases`, `get_purchase`, `wait_for_purchase`, `get_receipt`, `cancel_purchase`, and for answering texts `wait_for_text` and `answer_text`.
It also has MCP Events for the event `text.received`.
The MCP server is a thin client of the HTTP API with an agent's credential.
There is no approve tool, and `request_purchase` tells the agent that its owner has to approve.
The same server also runs over stdio, for apps that can only start a program.

### Connecting an agent

An agent app needs nothing but the address of `/mcp`.

1. The first request without a credential gets 401, with a pointer to the OAuth metadata.
2. The app registers itself and opens the owner's browser at `/oauth/authorize`, with PKCE.
3. That leads to `/connect/<id>` in the console.
   The owner sees the app's name, which is only its own claim, and where the answer goes, and says yes or no.
   They can name the agent or let it carry on as one they had before, which keeps its purchases.
   The page warns when that agent has never signed in from there before.
4. The app trades a one-time code for an access token of 1 hour and a refresh token of 90 days.
   Each refresh token works once.
   Using an old one again ends that sign-in, because it means that somebody else has a copy, and the owner gets a text about it.
   Two cases look the same and are not: windows of one app that renew at the same moment, which have a minute for that, and an app that never got the answer.
   So an old one goes on working for as long as nothing that came from it has been used.
   The agent's other sign-ins carry on.

Return addresses must be HTTPS, a port on this computer, or the scheme of an app.
A request at `/oauth/authorize` that is not in order ends on a plain page, and sends nobody anywhere.
Tokens and keys are kept as hashes, in `agents.json` or in the person's space.
Disconnecting an agent works at once.
What it asked for and nobody has approved is called off, a request that is still waiting for an answer gets 401, and what the owner has approved goes on.
The end is saved before the purchases are called off, so when BrowserNet stops in between, the next start does the rest.
Requests to `/mcp` that a foreign website caused are refused by their `Origin`.

## Console

Next.js on port 4200, started by `npm start`.
The owner token stays on the server: server components and server actions call the API, and the browser never sees it.
When the answer to a button gets lost, the page says that it does not know what happened, and never that nothing did.

Every page asks for a name and a password, through the browser's own prompt.
The password is derived from the owner token, so there is no second secret to keep.
A cookie would not do, because browsers send cookies for `localhost` to every port, and so to every other program that listens there.
A password is only sent to the console's own port, which nobody else can hold while BrowserNet runs.
`proxy.ts` checks the password for every request, and `lib/server.ts` checks it again before anything reaches the API.
`npm start` prints it, and opens the console through a page in `.data/` that only the owner can read.
That page leads to `/enter`, which takes the password out of the address again.

With accounts, the console has no token and no password of its own.
It passes on the session from the browser's cookie, and the API decides what that may do.
`proxy.ts` sends browsers without a session to `/sign-in`, which leads back to the page that was asked for.
Signing in and out, and deleting an account, are server actions, so another website cannot cause them.
No page is kept in a cache, because each belongs to one person.
On the internet, it answers for the public host name instead of `localhost`, and offers the apps that run on somebody else's servers too.

- Purchases: ready to pay, needing approval, active, then finished.
- One purchase: the quote with the store's own details, approve and decline, what is missing in the owner's account, the store's payment page, timeline, receipt or failure.
- Texts: the conversation by text, the connection to the owner's phone, and who answers.
- Connections: the Shop account, the connected agents, and how to connect each agent app.
- `/connect/<id>`: the owner's answer to an app that asks to be connected.
- Metrics.
- With accounts also `/sign-in`, and Account: where one is signed in, and deleting everything.

Product pictures come from `cdn.shopify.com`, the only other site that the content security policy allows.
Everything from an agent, an app or a store is shown as text, and links show their real host.

## Eval

Runs every scenario on every route N times through the HTTP API, acting as agent and owner.
It compares the result with `SCENARIOS[].expect` and the merchant's ledger, and checks for each run that `distinctSubmits <= 1`, that the charge equals the approved total or zero, that every User-Agent is BrowserNet's, that the audit chain is intact, and that no card number appears in any API response or database row.
It reports the ready-checkout, confirmed-completion, false-pay, double-submit, unknown-outcome and handoff rates with Wilson 95 percent intervals, plus median and p95 time from approval to confirmation.
Output is JSON and markdown.
