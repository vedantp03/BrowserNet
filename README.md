# BrowserNet

BrowserNet lets a shopping agent buy one thing for its owner.
The agent asks, BrowserNet gets a live quote, the owner approves that exact total, and the payment is submitted at most once.
BrowserNet then checks with the merchant what really happened before it reports an outcome.

Everything runs in test mode.
The only merchant is a local sandbox shop that misbehaves on purpose, and no real money can move.
`docs/ARCHITECTURE.md` has the design and the safety rules.

## Run it

You need Node 22 or newer and Google Chrome.

```sh
npm install
npm start          # API on 4100 and the sandbox shop on 4300 to 4302
npm run console    # in a second terminal: the owner's console on http://localhost:4200
```

The first start writes the owner token and the agent key to `.data/credentials.json`.
The console reads the owner token from there by itself.

To pay with test cards from your own [Link](https://link.com) account instead of the built-in test wallet, install `@stripe/link-cli`, log in with `link-cli auth login`, and start with:

```sh
BROWSERNET_WALLET=link-test npm start      # add BROWSERNET_LINK_CLI=/path/to/link-cli if it is not on the PATH
```

Every purchase then also needs your approval in Link.
It is still test mode, so no money moves.

## After the order

A confirmed order is not a delivered one.
BrowserNet keeps asking the merchant about each order for 30 days, often at first and at least once an hour later on.
It shows a cancellation with the merchant's reason, refunds, and tracking details, and when it last checked.
It never says that an item is on its way unless the merchant said so.

Before you approve, it warns you when the same item was requested from the same merchant in the last week, and when that merchant has cancelled earlier orders.

BrowserNet has to be running to notice any of this, and it catches up when it starts again.
It does not send notifications yet, so a cancellation shows up in the console and when your agent asks.

## Connect an agent

The MCP server talks to the running API with the agent key.
It has no tool for approving, because only the owner can do that, in the console.

```json
{
  "mcpServers": {
    "browsernet": {
      "command": "npx",
      "args": ["tsx", "apps/mcp/src/main.ts"],
      "cwd": "/path/to/BrowserNet",
      "env": {
        "BROWSERNET_API_URL": "http://localhost:4100",
        "BROWSERNET_AGENT_KEY": "agentKey from .data/credentials.json"
      }
    }
  }
}
```

If your MCP client does not support `cwd`, use the absolute path of `main.ts`.

## Check it

```sh
npm run check                                  # types and all tests
npm run eval -- --runs 5 --time-scale 0.2      # every scenario on both routes, checked against the shop's ledger
npm run build -w @browsernet/console && npm run check:browser -w @browsernet/console
```

## Known limits

- Link adds an overcharge buffer to every request, and link-cli 1.7.1 cannot turn it off. BrowserNet accepts that in test mode only and shows you the most a store could charge. Real payments stay off until the buffer can be 0. `packages/wallet/README.md` has the results of the check against the real tool.
- When BrowserNet is killed with SIGKILL, its headless Chrome keeps running and has to be ended by hand. It cannot reach any site, because its proxy ends with BrowserNet.
- Only one BrowserNet process may use a database at a time.
