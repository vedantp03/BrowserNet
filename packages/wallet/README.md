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

Drives `@stripe/link-cli`. It is off by default and needs the owner's own login. It has been tested **only against a fake executable** in `test/fake-link-cli.ts`, never against the real CLI.

What it does to stay safe:

- One function builds every command line, and it throws without `--test`. Commands are argument arrays and never go through a shell. Values that start with a dash are refused.
- After creating a request, and on every later read, it checks that the buffer is exactly 0 and that the amount, currency and merchant are the approved ones. A missing `buffer_amount` counts as a buffer. A request that fails the check is cancelled and refused.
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

### Assumptions to check against the real CLI

The documentation does not settle these. Where a guess is wrong, the wallet should refuse the spend, not overspend.

1. **`--buffer-amount 0` is the flag for `buffer_amount`.** The docs name the parameter but not the flag.
2. `buffer_amount` appears in the output of both `create` and `retrieve`. The docs' sample output does not show it.
3. `--test` is accepted by `retrieve` and `cancel`. The docs show it only for `create`.
4. `--format json` is accepted by `create` and `cancel`. The docs show it only for `retrieve` and some other commands.
5. The card file holds either the whole response or the card object alone. Both are accepted.
6. The card file's `billing_address` has a name and a postal code in test mode.
7. Test mode returns `4000009990001984` or `4242424242424242`. The docs say "such as" for the first.
8. `expires_at` is ISO 8601 or Unix seconds, and may be absent.
9. Commas and colons cannot be escaped in `--line-item`, so they are replaced with spaces.
10. A discount is a positive amount in `--total type:discount`.
11. Link accepts the merchant URL. The local sandbox's `http://localhost` origin may well be rejected.
12. A repeated `create` with the same key exits with 0 and prints the request's current status.
13. The executable is called `link-cli` and exits with a code other than 0 on every error.
