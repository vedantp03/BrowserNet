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
- It only shows and buys from [stores that it could check](#which-stores-it-buys-from).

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
What stands in quotation marks is the store's own wording, and everything else is BrowserNet's.
BrowserNet also texts you when one of your other agents wants to buy something, and when an order is placed, gets its number, is on its way, is late, is out for delivery, arrives or is cancelled.
When Shop has an estimate of when it arrives, you get that too, and again when it changes, up to three times.
Not every store gives one, and then the tracking link is the place to look.
You answer a request of another agent with YES or NO, because that agent does not read your texts.

**Let your own agent answer.**
Your own agent can answer every text, and understands whole sentences, such as "is it dishwasher safe?" or "get me a candle too".
Choose it on that page, under **Who answers**.

- **Claude Code, Codex, OpenCode or OpenClaw**, if it is installed on this computer and signed in.
  BrowserNet starts it for each text, so nothing has to stay open.
  When [several people share one BrowserNet](#share-one-browsernet-with-others), the page has one line to run on your own computer instead, once.
  You choose Connect on the page that opens, and can close the terminal.
  Your agent then answers whenever that computer is awake, also after a restart.
  The same line again brings the newest version, or another agent.
  `node ~/.browsernet/<host>/agent.mjs --stop` ends it, `--sign-out` also disconnects the agent and deletes everything that the program has kept, and `--help` shows the rest.
- **Claude or ChatGPT**, when BrowserNet is [on the internet](#put-it-on-the-internet).
  Connecting one there also lets it answer your texts, unless you untick that.
  A chat app only works while somebody talks to it, so BrowserNet has to be able to wake it when you text, and the Texts page has the steps for that.
  For Claude you make a task that BrowserNet can start, which needs a paid plan, and ChatGPT can watch for your texts by itself.
  Waking can take a minute or two, and for a while after that the answers come faster.
- **Any other agent that you have connected.**
  Choose it, and then tell it in its own app: "Answer my texts on BrowserNet".
  It answers for as long as it keeps listening, and a chat app may stop that by itself after a while.

Its answers count towards your own plan with whoever makes that agent.
It can never approve a purchase: only your own YES to a price can, and that goes to BrowserNet alone.
The programs in the first group get BrowserNet's tools for shopping and nothing else, so what a store writes cannot make them read a file or run anything.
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
Shop ends a connection from such a link after about an hour.
Until you connect it again, BrowserNet cannot get prices or see news about your orders, so it texts you when that happens while an order is under way.
A connection that you make in the console lasts, if this BrowserNet has [its own registration with Shop](#settings).
Without a registration, that one ends after about an hour too.
On the internet, and with a registration, the text has a link to BrowserNet's own page instead.
You connect Shop there once, and it stays connected.

Apps that run on somebody else's servers, such as ChatGPT or claude.ai in a browser, cannot reach this BrowserNet, because it is not on the internet.
One that you [put there](#put-it-on-the-internet) shows how to connect them too.

### Which stores it buys from

Anybody can open a store on Shopify, and Shop does not say which ones can be trusted.
So BrowserNet looks at every store itself before it shows anything from there, again before it opens a checkout, and once more before it hands you the payment page.
A store has to have all of these:

- a website of its own, whose domain was registered at least two years ago according to the domain's registry,
- at least 20 ratings at Shop that belong to its own offers, with an average of 3.8 of 5 or better,
- no entry in `BROWSERNET_BLOCKED_STORES`.

The rating of a product is no help here, because Shop shows the same one for everybody who sells it, even for a store that opened yesterday.
No agent can get around this, and the price that you are asked about says how old the store's web address is and what its ratings are.
Some good stores are left out: young ones, ones that hardly anybody has rated yet, and ones whose registry does not publish the date, such as `.us`, `.co`, `.io`, `.de`, `.eu` and `.com.au`.
A store that is only a part of somebody else's website is left out too.
Nobody can promise you that a store is honest.
Shopify does not say who may write the ratings, and somebody could buy an old domain, so look at the store's page before you pay.

### Settings

| Variable | Default | |
| --- | --- | --- |
| `BROWSERNET_COUNTRY` | `US` | Products and prices for this country |
| `BROWSERNET_CURRENCY` | `USD` | The currency of your limits. Offers in another one are left out |
| `BROWSERNET_MAX_PURCHASE` | `2000` | The most one purchase may cost, in whole units of the currency |
| `BROWSERNET_MAX_DAY` | `5000` | The most you can approve in 24 hours |
| `BROWSERNET_BLOCKED_STORES` | none | Websites of stores that nobody can buy from here, with commas between them |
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
It shows a cancellation with the store's reason, refunds, tracking details and Shop's delivery estimate, and when it last checked.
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

This runs on your own computer, with play money.
[Put it on the internet](#put-it-on-the-internet) says how others can reach it.
Each person opens their invitation, enters their phone number, sends the text that the page shows, and gets a code to sign in with.
The text has to go out over iMessage, from the phone or address that they entered.
An invitation works once, within 30 days.
After that their number is enough to sign in, on any device, and there are no passwords.
Everybody has agents, a Shop account, texts and purchases of their own, and nobody sees those of anybody else.
These accounts are kept apart from the BrowserNet that `npm start` runs, and the two cannot run at the same time.

| Variable | Default | |
| --- | --- | --- |
| `BROWSERNET_SECRET_KEY` | made at the first start, in `.data/shared-key.json` | Encrypts phone numbers, texts and sign-ins in the database. Nothing of that can be read again without it, so keep a copy. `openssl rand -base64 32` makes one |
| `BROWSERNET_DATABASE_URL` | none | The direct address of a Postgres database, not that of a connection pooler. Without it, one is kept in `.data/` |

## Put it on the internet

This puts a BrowserNet with accounts on [Fly.io](https://fly.io), with play money until you [change that](#real-purchases).
Fly.io wants a credit card.
In December 2026 this cost about $8 a month in Virginia (`iad`), $3.70 for the server and $4 for the smallest database, and a little more in other places.
Backups fit into the free 5 GB of storage.
What pages and answers send costs $0.02 a GB, and `BROWSERNET_MAX_DAILY_MB` in `fly.toml` keeps that under $2 a month.
Taxes come on top.
Fly.io itself has no limit that stops anything, only an email when a month gets close to an amount that you choose.

Give it a [Photon project](#texting-from-phones) of its own.
Two BrowserNets that share one would both read and answer every text.

1. Install Fly.io's program with `brew install flyctl`, and log in with `fly auth login`.
   On the **Billing** page of the dashboard, choose the Developer plan, because the Free plan has no storage for backups.
   Then have Fly.io write to you before a month costs more than you want: `fly billing alert set 10`.
2. In `fly.toml`, choose a name for `app`, set `primary_region` to a place near you, and set `BROWSERNET_PUBLIC_URL` to `https://<name>.fly.dev`.
   `fly platform regions` shows the places, and which of them have databases.
3. Make the app, its database and the place for its backups.
   `fly mpg list --org personal` shows the ID of the database.
   Without `--plan dev-256`, Fly.io makes a database for $38 a month.
   `fly mpg create` and `fly storage create` print passwords, which nobody has to write down.

   ```sh
   fly apps create <name>
   fly mpg create --name <name>-db --region <region> --plan dev-256 --pg-major-version 17
   fly mpg attach <database ID> --variable-name BROWSERNET_DATABASE_URL --username fly-user --database fly-db --hide-connection-string
   fly storage create
   ```

   On the bigger database plans, `attach` gives the address of a connection pooler, which BrowserNet refuses.
   Set `BROWSERNET_DATABASE_URL` yourself then, to the direct address on the database's **Connection** page.
4. Write the secrets into a file called `.env.fly` in this folder, which git ignores, and hand them over.
   Put a copy of `BROWSERNET_SECRET_KEY` into your password manager, and never make a second one.
   Without it, neither the accounts nor their backups can be read again.

   ```sh
   [ -e .env.fly ] || echo "BROWSERNET_SECRET_KEY=$(openssl rand -base64 32)" > .env.fly
   # add PHOTON_PROJECT_ID, PHOTON_API_KEY, SHOP_CLIENT_ID and SHOP_CLIENT_SECRET with an editor
   fly secrets import --stage < .env.fly
   ```
5. In Shopify's Dev Dashboard, add `https://<name>.fly.dev/connections/shop/callback` as a redirect address.
6. Start it, also after every change.
   Only one BrowserNet can use the database, so there must not be a spare one.

   ```sh
   fly deploy --ha=false
   ```
7. Make an invitation for each person, yourself included:

   ```sh
   fly ssh console -C "browsernet invite"
   ```

On the Free plan it costs about $6 a month, because $5 of usage are free.
Leave out `fly storage create` then, and add the bucket, the address and the keys of some other storage to `.env.fly`, under the names in the table below.

### Real purchases

`BROWSERNET_MONEY` in `fly.toml` says what people pay with, and BrowserNet does not start without it.
With `real`, everybody pays at the store themselves, on the page that the text after their YES leads to.
It needs a database of its own, which costs nothing more in the same cluster, so everybody signs up again.

1. Make the database, and have BrowserNet use it.
   This leaves the accounts with play money where they are.

   ```sh
   fly mpg databases create <database ID> --name real
   fly secrets unset --stage BROWSERNET_DATABASE_URL
   fly mpg attach <database ID> --variable-name BROWSERNET_DATABASE_URL --username fly-user --database real --hide-connection-string
   ```
2. In `fly.toml`, set `BROWSERNET_MONEY = "real"`, and for the beginning a low `BROWSERNET_MAX_PURCHASE` and `BROWSERNET_MAX_DAY`.
3. Run `fly deploy --ha=false`, and make new invitations.
   Should BrowserNet say that these accounts are for play money, the server has started once in between.
   Make another database under another name then.
4. Make a backup right away with `fly ssh console -C "browsernet backup"`.
   The next one by itself can take a day, because the last one with play money counts too.

### Your own domain

For a domain of your own, run `fly certs add <domain>` and make the records that it shows.
Then change `BROWSERNET_PUBLIC_URL`, add the new redirect address at Shopify, and deploy again.
Agents have to be connected again after that, because their address has changed.

### Watch it, and keep backups

Fly.io starts the server again when it stops answering, but tells nobody.
Let a service such as [UptimeRobot](https://uptimerobot.com) look at `https://<name>.fly.dev/status` every few minutes, and write to you when that fails.
It answers with 503 when the pages, the way for agents, the database, the connection for texts or the backups do not work, and says which.

Only invited people get in, and each visitor can only ask for so much in a minute.
Every day BrowserNet makes an encrypted backup, and keeps those of the last 30 days.

```sh
fly ssh console -C "browsernet backup"            # makes one now
fly ssh console -C "browsernet backup --list"
```

A backup goes into a new, empty database, which then takes the place of the old one.
What happened after that backup is undone.
Agents, browsers and accounts that were removed since then have access again, and texts that came before the new start get no answer.
Do this once before you need it:

```sh
fly mpg databases create <database ID> --name restored
fly mpg attach <database ID> --variable-name BROWSERNET_RESTORE_URL --username fly-user --database restored --hide-connection-string
fly console --vm-cpu-kind shared --vm-cpus 1 --vm-memory 512 -C "browsernet backup --restore latest"
fly secrets unset --stage BROWSERNET_DATABASE_URL BROWSERNET_RESTORE_URL
fly mpg attach <database ID> --variable-name BROWSERNET_DATABASE_URL --username fly-user --database restored --hide-connection-string
fly deploy --ha=false
```

Elsewhere, the `Dockerfile` works with any server that does the HTTPS in front of it and passes everything on to port 8080.

| Variable | Default | |
| --- | --- | --- |
| `BROWSERNET_PUBLIC_URL` | none | Where people open it, such as `https://example.com`. Also needs `BROWSERNET_SECRET_KEY`, `BROWSERNET_DATABASE_URL` and `BROWSERNET_MONEY` |
| `BROWSERNET_MONEY` | none | What people pay with: `play` or `real`. BrowserNet with accounts does not start without it, unless it runs with `--play-money` |
| `BROWSERNET_PUBLIC_PORT` | `8080` | Where it waits for what comes from the internet |
| `BROWSERNET_VISITOR_HEADER` | none | The header in which the server in front says who the visitor is, such as `fly-client-ip`. It must not let visitors set that themselves |
| `BROWSERNET_MAX_DAILY_MB` | none | How many MB it may send in one day, and a tenth of that to any one visitor. After that, its pages and its way for agents are closed until midnight UTC, and texts still work |
| `BUCKET_NAME`, `AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | none | Where backups go: any storage that works like Amazon S3 |
| `AWS_REGION` | `auto` | The region of that storage |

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
npm run check:postgres                         # accounts, lock and backups on a real Postgres, needs Docker
npm run check:e2e -w @browsernet/console       # connects an agent and buys something, in a real browser
npm run check:programs                         # the agents that are installed here get nothing but BrowserNet's tools, without using their AI
npm run eval -- --runs 5 --time-scale 0.2      # every practice scenario on both routes, checked against the shop's ledger
npm run build -w @browsernet/console && npm run check:browser -w @browsernet/console
```

## Known limits

- You pay at real stores yourself.
  BrowserNet paying for you needs a card that is limited to the exact total, and Link adds an overcharge buffer that link-cli 1.7.1 cannot turn off. `packages/wallet/README.md` has the details.
- BrowserNet answers texts and follows orders only while it runs.
- With accounts, an agent only answers texts while the computer with its program is awake, while its app keeps waiting for texts, or when BrowserNet can wake it, which works for Claude and ChatGPT.
  At any other time the fixed rules answer, and say so once.
  When an agent could not be woken, BrowserNet answers by itself for ten minutes before it tries again.
- The program for answering texts runs on macOS and Linux, and starts by itself once you have logged in.
  On a Linux computer without a screen, `loginctl enable-linger` keeps it running after you have logged out.
  Where nothing can start it, such as in most containers, it says so and answers for as long as its window is open.
  On Windows it needs WSL, with the agent installed there too.
- With accounts, whoever has the phone has the account.
  Somebody who gives up a phone number should delete their account first, because the number can go to somebody else.
  A number cannot be changed yet.
- Claude Code, Codex, OpenCode and OpenClaw were tried in their versions of December 2026.
  OpenCode 2 cannot be used yet, only OpenCode 1.
  Each is told to leave out everything but BrowserNet's tools in its own way, and a new version can change that, which `npm run check:programs` finds out.
- Without a public address or a registration with Shop, connecting Shop from a phone lasts about an hour.
- When the practice shop's BrowserNet is killed with SIGKILL, its headless Chrome keeps running and has to be ended by hand.
  It cannot reach any site, because its proxy ends with BrowserNet.
- Only one BrowserNet process may use a database at a time.
  With Postgres, a second one waits for the first to stop, and gives up after 90 seconds.
- A program that can read your files can read BrowserNet's keys in `.data/`, and then approve purchases.
  Run agents that you do not trust in a sandbox without access to that folder.
- While BrowserNet runs, no other program can answer in its place at `localhost`.
  While it does not run, another program can, so do not type the console's password when BrowserNet is off.
