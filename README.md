# BrowserNet

Connect your AI shopping agent, and know whether its orders really went through.

AI agents can find things to buy, but an order can still fail at the checkout, or be cancelled later without you noticing.
BrowserNet sits between your agent and the store to make those orders something you can count on.
Your agent finds the item, and BrowserNet gets the exact total from the store's checkout, with shipping and tax.
You approve that total and pay on the store's checkout page, and BrowserNet tracks the order from there.
Once it is set up, all of this works by text message: you say what you want, get one item with its full price, and answer YES or NO.

> **Status: early.** The flow is tested up to the payment page with a real Shop account at three real stores, but not yet with a real payment. Shopping by text from a real iPhone works from the first text to the YES, so far only with [play money](#try-it-with-play-money).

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
Claude Desktop is not among them when [several people share one BrowserNet](#share-one-browsernet-with-others).
Now ask your agent for something, such as "find me wool socks under $25 and request the best ones".
The purchase shows up in the console.

### Shop by text

Open **Texts** in the console and write what you want, such as "a mug for my dad, not too pricey".
You get one item with its full price.
YES gets you the link to pay, and NO shows you the next one.
BrowserNet also texts you when one of your other agents wants to buy something, and when an order is placed, shipped or cancelled.
You answer a request of another agent with YES or NO, because that agent does not read your texts.

**Let your own agent answer.**
Press **Let Claude Code answer** on that page, and your own Claude Code answers every text and understands whole sentences, such as "is it dishwasher safe?" or "get me a candle too".
BrowserNet starts it for each text, so nothing has to stay open.
It has to be installed on this computer and signed in, and its answers count towards your own Claude plan.
It can never approve a purchase: only your own YES can.
Without it, BrowserNet answers by fixed rules, which know simple texts such as "wireless keyboard under $70", "cheaper" or "in blue".
BrowserNet itself uses no AI service and has no running costs.

**Text from your phone.**
Enter your phone number on the same page, and text "hi" to the number that it shows you.
From then on everything happens in Apple's Messages app, and you can leave the console closed as long as BrowserNet is running.
A service called [Photon](https://photon.codes) carries the texts, and whoever runs BrowserNet [sets it up once](#texting-from-phones).
Photon can read these texts, including your address and payment links.
BrowserNet answers no other number than yours.

**Connect Shop from your phone.**
You can also skip Shop in the console.
A store only names its full price once it knows where to deliver, so your item waits for your Shop account, for up to a day.
BrowserNet texts you a link and a code for that, also when another agent picked the item.
Once you have allowed the connection on Shop's page, it goes on with the same item by itself.
Text LINK when you need a new link, NO to drop the item, and DONE when you have added something that was missing, such as an address.
Shop ends a connection from a phone after about an hour.
Until you connect it again, BrowserNet cannot get prices or see news about your orders, so it texts you when that happens while an order is under way.
A connection that you make in the console lasts, if this BrowserNet has [its own registration with Shop](#settings).
Without a registration, that one ends after about an hour too.

Apps that run on somebody else's servers, such as ChatGPT or claude.ai in a browser, cannot reach this BrowserNet, because it is not on the internet.

### Settings

| Variable | Default | |
| --- | --- | --- |
| `BROWSERNET_COUNTRY` | `US` | Products and prices for this country |
| `BROWSERNET_CURRENCY` | `USD` | The currency of your limits. Offers in another one are left out |
| `BROWSERNET_MAX_PURCHASE` | `2000` | The most one purchase may cost, in whole units of the currency |
| `BROWSERNET_MAX_DAY` | `5000` | The most you can approve in 24 hours |
| `SHOP_CLIENT_ID`, `SHOP_CLIENT_SECRET` | none | Your own registration with Shop. With it, Shop stays connected once you have connected it in the console |
| `PHOTON_PROJECT_ID`, `PHOTON_API_KEY` | none | Your project at Photon. Without it, nobody can text from their phone |

You can also put them in a file called `.env` in this folder, which git ignores.

To get a registration, create an Agent Identity in Shopify's [Dev Dashboard](https://dev.shopify.com/dashboard) and add `http://localhost:4200/connections/shop/callback` as its redirect address.

#### Texting from phones

This is done once for a BrowserNet, and not by the people who use it.

1. Sign up at [Photon](https://app.beta.photon.codes) and make a project with **Start from scratch**.
2. Open [API keys](https://app.beta.photon.codes/project/api-keys) and copy the project ID under the title.
3. Create a key with **Custom** and the permissions `project:read`, `project:write`, `platforms:read` and `platforms:write`. It is shown only once.
4. Put both into `.env` and start BrowserNet again:

```sh
PHOTON_PROJECT_ID=pho_prj_...
PHOTON_API_KEY=...
```

Photon's free plan has room for 25 phones.
Whoever has the key can read all the texts and answer them, so keep it out of the code.

BrowserNet only acts on texts that come over iMessage, because the sender of an SMS can be faked.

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
If two orders fit, you say in the console which one it was.
Without any sign of an order, it closes the purchase after a day.

BrowserNet has to be running and connected to your Shop account to notice any of this, and it catches up when it is again.
With your phone connected, you get a text about it.
Without, a cancellation shows up in the console and when your agent asks.

## Try it with play money

```sh
npm run play-money
```

This searches the same real stores and gets their real prices, so it needs your Shop account too.
After your YES, BrowserNet checks the store's checkout once more and then only plays the payment.
You get no payment link, the store gets no order, and nothing is really bought.
For each price, BrowserNet opens a checkout at the store that is never paid.
These purchases are kept apart from real ones.

## Share one BrowserNet with others

```sh
npm run accounts      # needs Photon, see above
npm run invite        # in another window: a link for one new person
```

This is the first part of a hosted BrowserNet, and so far only for trying it out on your own computer with play money.
Each person opens their invitation, enters their phone number, sends the text that the page shows, and gets a code to sign in with.
The text has to go out over iMessage, from the phone or address that they entered.
An invitation works once, within 30 days.
After that their number is enough to sign in, on any device, and there are no passwords.
Everybody has agents, a Shop account, texts and purchases of their own, and nobody sees those of anybody else.
These accounts are kept apart from the BrowserNet that `npm start` runs, and the two cannot run at the same time.

| Variable | Default | |
| --- | --- | --- |
| `BROWSERNET_SECRET_KEY` | made at the first start, in `.data/shared-key.json` | Encrypts phone numbers, texts and sign-ins in the database. Nothing of that can be read again without it, so keep a copy. `openssl rand -base64 32` makes one |
| `BROWSERNET_DATABASE_URL` | none | A Postgres database. Without it, one is kept in `.data/` |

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

- You pay at real stores yourself.
  BrowserNet paying for you needs a card that is limited to the exact total, and Link adds an overcharge buffer that link-cli 1.7.1 cannot turn off. `packages/wallet/README.md` has the details.
- BrowserNet runs on your own computer, and answers texts only while it runs.
  It has [accounts for several people](#share-one-browsernet-with-others), but is not ready to be put on the internet yet.
- With accounts, no agent can answer texts by itself yet, so the fixed rules do.
  Agents can request purchases as usual.
- With accounts, whoever has the phone has the account.
  Somebody who gives up a phone number should delete their account first, because the number can go to somebody else.
  A number cannot be changed yet.
- With accounts, times on the pages are in the time zone of the computer that BrowserNet runs on.
- Claude Code is the only agent that can answer your texts so far.
  Other agents can still request purchases, and you can approve those by text.
- Connecting Shop from a phone lasts about an hour, because Shop only lets a registered app stay connected through a page with a public address.
  A hosted version will not have this limit.
- When the practice shop's BrowserNet is killed with SIGKILL, its headless Chrome keeps running and has to be ended by hand.
  It cannot reach any site, because its proxy ends with BrowserNet.
- Only one BrowserNet process may use a database at a time.
- A program that can read your files can read BrowserNet's keys in `.data/`, and then approve purchases.
  Run agents that you do not trust in a sandbox without access to that folder.
- While BrowserNet runs, no other program can answer in its place at `localhost`.
  While it does not run, another program can, so do not type the console's password when BrowserNet is off.
