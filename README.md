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

- The Link wallet has only been tested against a fake command line tool, never the real one. `packages/wallet/README.md` lists what to verify first.
- When BrowserNet is killed with SIGKILL, its headless Chrome keeps running and has to be ended by hand. It cannot reach any site, because its proxy ends with BrowserNet.
- Only one BrowserNet process may use a database at a time.
