# @browsernet/wallet

Two wallets behind the `WalletAdapter` contract. Neither can spend real money.

```ts
createSandboxWallet({ approval: "auto" | "deny" | "manual", clock })
createLinkTestWallet({ binary: "link-cli", workDir, run })
```

Rules that hold for both:

- The same idempotency key returns the same spend. The same key with a different merchant, item, total or currency rejects. The context text is not part of the terms.
- `credential()` works only for an approved spend that has not expired or been cancelled. The same conditions are checked again when the handle is used.
- `credential()` may be called more than once, but only one handle per spend can ever produce the card. This is tracked in memory, so it covers one process. Core covers restarts, because it never executes a purchase twice.

## Sandbox wallet

Issues `4000 0099 9000 1984` with a random CVC. Spends expire 30 minutes after they were requested. In manual mode `approveSpend(id)` and `denySpend(id)` play the owner's part, and `approvalUrl` is an address under `.invalid` that nothing serves. Spends live in memory: after a restart they are gone, and cancelling a forgotten one succeeds because it can no longer be used.

## Link in test mode

Drives `@stripe/link-cli`. It is off by default and needs the owner's own login. The automated tests use a fake executable, `test/fake-link-cli.ts`.

Link adds an overcharge buffer to every request, and link-cli 1.7.1 has no option to turn it off.
In a real test request for $50.36 the buffer was $10.07, so the store could have charged $60.43.
The wallet asks for a buffer of 0 first.
When the CLI answers that it does not know the option, the wallet accepts Link's buffer and reports the most that can be charged as `maxCharge`.
It may do that only because nothing is charged in test mode.
**A wallet for real money must refuse instead**, until Link can turn the buffer off.

What it does to stay safe:

- One function builds every command line, and it throws when test mode is not requested. `--test` goes to `create`, where the mode is fixed. `retrieve` rejects the option. Commands are argument arrays and never go through a shell. Values that start with a dash are refused.
- After creating a request, and on every later read, it checks the buffer, and that the amount, currency and merchant are the approved ones. The buffer must be 0, or the one that Link reported when the CLI could not turn it off, at most as large as the amount. A missing or changed `buffer_amount` is refused. A request that fails the check is cancelled and refused.
- The card goes to a 0600 file in a new 0700 directory, which is removed on success, error and timeout. If removal fails, the card is not handed out. Only a kill of the BrowserNet process itself between the write and the removal can leave a `browsernet-link-*` directory behind.
- A card number that is not one of the test numbers in Stripe's documentation is refused.
- The CLI's stderr is discarded. Errors carry fixed wording and the exit code, never output.
- It hands out a card only for spends requested through the same wallet object. After a restart, call `requestSpend` again with the same key, and Link returns the original request.

| Link status | Spend status |
| --- | --- |
| `created`, `pending_approval` | `pending` |
| `requires_action` with resolution `auto_resume` | `pending`, with `action_url` as the approval URL |
| `requires_action` with any other resolution, or none | `failed` |
| `approved` | `approved` |
| `submitted`, `succeeded` | `approved`, but `credential()` refuses because the card is in use |
| `failed`, `denied`, `expired` | the same |
| `canceled` | `cancelled` |
| anything else | an error |

### Checked against the real CLI

Checked by hand on 2026-12-21 with link-cli 1.7.1, the owner's login and test mode requests only.
A full checkout then ran with this package's own code: an agent asked over MCP, the owner approved in the console and in Link, and Chrome paid at the sandbox shop with Link's test card.
The approved total was $48.19, Link allowed up to $57.83, and the shop charged $48.19.

| Question | Answer |
| --- | --- |
| Is `--buffer-amount` the option for the buffer? | It is an unknown flag in `create` and `update`. The wallet still tries it first, so the buffer goes away once Link adds it under that name. |
| Is `buffer_amount` in the output? | Yes, in `create` and `retrieve`, next to `buffer_source`. |
| Is `--test` accepted everywhere? | No. `create` accepts it and `retrieve` rejects it. |
| What does `--format json` print? | `create` and `retrieve` print a list with one request. `cancel` prints a bare object. |
| What does the card file hold? | An object with some request fields and `card`, which has a billing name and postal code. |
| Which card does test mode return? | A Visa ending in 1984. Its number passed the test card check. |
| How are times written? | `expires_at` is ISO 8601, 7 days ahead. The card's `valid_until` is also text in that form. |
| Is a localhost merchant URL accepted? | Yes, in test mode. |
| What does a repeated `create` with the same key do? | It exits with 0 and returns the same request. |
| How are errors reported? | JSON with `code` and `message` on stdout, and exit code 1. |

Nothing in the output says whether a request is in test mode.
The known test card number is therefore the only confirmation that comes from Link itself.

### Still assumed

1. Commas and colons cannot be escaped in `--line-item`, so they are replaced with spaces.
2. A discount is a positive amount in `--total type:discount`.
3. `requires_action`, `denied` and `expired` look as documented. No real request has reached them yet.
4. `cancel` works on an approved request in live mode as it does in test mode.
