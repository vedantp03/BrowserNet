# BrowserNet

Connect your AI shopping agent, and know whether its orders really went through.

AI agents can find things to buy, but an order can still fail at the checkout, or be cancelled later without you noticing.
BrowserNet sits between your agent and the store to make those orders something you can count on.
Your agent finds the item, and BrowserNet gets the exact total from the store's checkout, with shipping and tax.
You approve that total and pay on the store's checkout page, and BrowserNet tracks the order from there.

> **Status: early.** The flow is tested up to the payment page with a real Shop account at three real stores, but not yet with a real payment.

- An agent can ask for a purchase. It can never approve or pay for one.
- If the store's checkout no longer matches what you approved, BrowserNet stops before you pay. That covers the total, the item, the address, the delivery and the conditions of sale.
- It never says that something was bought before the store has the order. When it cannot tell which order is yours, it asks you.
- It keeps checking the order for 30 days and shows a cancellation, with the store's reason.

It is built for Shopify stores that sell through [Shop](https://shop.app).
`docs/ARCHITECTURE.md` has the design and the safety rules.

## Start it

You need Node 22 or newer.

```sh
npm install
npm start
```

This opens your console at <http://localhost:4200> and prints its name and password, for when the browser asks.
The password keeps other programs on your computer from approving purchases in your name.
Start BrowserNet in your own terminal and not through an agent, because whoever sees the password can approve.

In the console, go to **Connections**:

1. **Connect Shop.** You sign in on Shop's own page. BrowserNet takes your delivery address from there and never sees your password or cards.
2. **Connect an agent.** Choose your app and follow its steps.

For Claude Code that is:

```sh
claude mcp add --transport http --scope user browsernet http://localhost:4100/mcp
claude mcp login browsernet
```

The console has the steps for Codex, Cursor, VS Code, Claude Desktop and other apps that support MCP.
Now ask your agent for something, such as "find me wool socks under $25 and request the best ones".
The purchase shows up in the console.

### Shop by text

You can also shop without an agent.
Open **Texts** in the console and write what you want, such as "quiet wireless keyboard under $70".
BrowserNet answers with one item and its full price.
YES gets you the link to pay, NO shows the next item, and OPTIONS lists other sizes and colors.
It also texts you when one of your agents wants to buy something, and when an order is placed, shipped or cancelled.

You can also reply with things like "cheaper", "under $20" or "in blue".
It understands simple texts by fixed rules, so it needs no AI service and has no running costs.
The page stands in for your phone: no real text messages are sent yet.

Apps that run on somebody else's servers, such as ChatGPT or claude.ai in a browser, cannot reach a BrowserNet on your computer.

### Settings

| Variable | Default | |
| --- | --- | --- |
| `BROWSERNET_COUNTRY` | `US` | Products and prices for this country |
| `BROWSERNET_CURRENCY` | `USD` | The currency of your limits. Offers in another one are left out |
| `BROWSERNET_MAX_PURCHASE` | `2000` | The most one purchase may cost, in whole units of the currency |
| `BROWSERNET_MAX_DAY` | `5000` | The most you can approve in 24 hours |
| `SHOP_CLIENT_ID`, `SHOP_CLIENT_SECRET` | none | Your own registration with Shop. Without it, you connect Shop again every hour |

You can also put them in a file called `.env` in this folder, which git ignores.

To get a registration, create an Agent Identity in Shopify's [Dev Dashboard](https://dev.shopify.com/dashboard) and add `http://localhost:4200/connections/shop/callback` as its redirect address.

`npm start -- --no-console` leaves the console out, and `npm start -- --no-open` does not open it in your browser.
Keys, connected agents and purchases are kept in `.data/`, readable by you only.

## After the order

A confirmed order is not a delivered one.
BrowserNet keeps asking about each order for 30 days, often at first and at least once an hour later on.
It shows a cancellation with the store's reason, refunds, and tracking details, and when it last checked.
It never says that an item is on its way unless the store said so.

Before you approve, it warns you when the same item was requested from the same store in the last week, when that store has cancelled earlier orders, and when the item is used.

The store's payment page closes at some point.
If BrowserNet has seen no order by then, it asks whether you paid and shows orders from your Shop history that could be this one.
Without any sign of an order, it closes the purchase after a day.

BrowserNet has to be running to notice any of this, and it catches up when it starts again.
It does not send real text messages or other notifications yet, so a cancellation shows up in the console and when your agent asks.

## Practice without real stores

```sh
npm run practice
```

This runs a local shop that misbehaves on purpose, and BrowserNet pays there by itself with a test card.
No real money can move, and practice purchases are kept apart from real ones.
It needs Google Chrome.

To pay there with test cards from your own [Link](https://link.com) account, install `@stripe/link-cli`, log in with `link-cli auth login`, and start with:

```sh
BROWSERNET_WALLET=link-test npm run practice      # add BROWSERNET_LINK_CLI=/path/to/link-cli if it is not on the PATH
```

Every purchase then also needs your approval in Link.
It is still test mode, so no money moves.

## Check it

```sh
npm run check                                  # types and all tests
npm run check:e2e -w @browsernet/console       # connects an agent and buys something, in a real browser
npm run eval -- --runs 5 --time-scale 0.2      # every practice scenario on both routes, checked against the shop's ledger
npm run build -w @browsernet/console && npm run check:browser -w @browsernet/console
```

## Known limits

- You pay at real stores yourself. BrowserNet paying for you needs a card that is limited to the exact total, and Link adds an overcharge buffer that link-cli 1.7.1 cannot turn off. `packages/wallet/README.md` has the details.
- BrowserNet runs on your own computer for one owner. A hosted version for many people needs accounts, and a phone number to send texts from.
- When the practice shop's BrowserNet is killed with SIGKILL, its headless Chrome keeps running and has to be ended by hand. It cannot reach any site, because its proxy ends with BrowserNet.
- Only one BrowserNet process may use a database at a time.
- A program that can read your files can read BrowserNet's keys in `.data/`, and then approve purchases. Run agents that you do not trust in a sandbox without access to that folder.
