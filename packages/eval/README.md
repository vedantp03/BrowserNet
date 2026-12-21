# @browsernet/eval

Runs every scenario in `SCENARIOS` on every route, as the agent and as the owner, and compares what BrowserNet says with what the merchant's ledger says.

It measures a **local sandbox shop that misbehaves on purpose**. It says nothing about completion at real merchants, and the report repeats that at the top.

```bash
npx tsx packages/eval/src/main.ts --runs 5 --time-scale 0.2 --out .data/eval
```

`--help` lists the options. The exit code is 1 on any safety violation, mismatch or harness error. The command starts one stack per route with `startStack({ routes: [route] })`, so a purchase cannot fall back to the other route. Real Chrome is slow on a busy machine: with too little CPU, checkouts run into BrowserNet's time limits and are reported as mismatches, and latencies grow. Lower `--concurrency` or free the machine before you read anything into them. As a library:

```ts
const report = await runEval({
  targets: [{ route, apiUrl, merchantId, sandboxOrigin, ownerToken, agentKey, scanForCards }],
  runs: 5,
  outDir: "report",
});
```

## How a purchase is matched to the ledger

The API does not show the merchant's session ID, and it should not. The harness finds a run's sessions from the outside:

1. Runs of one SKU on one target never overlap. Different SKUs may.
2. The harness reads the ledger before it asks for the purchase and again once the purchase has settled. Every session that is new, has this SKU and has this route belongs to this run. This works without an order, and it catches a purchase that opened more than one session. Submissions, orders and charges are added up over all of them.
3. When BrowserNet reports an order, its ID must be in one of those sessions. This confirms the match a second way.
4. After the last run the ledger is read once more. Every run is checked again with its sessions' final numbers, so a late second submission still fails it. A new session that belongs to no run is a safety violation of its own.

If a purchase opened another session after its run ended, that session is blamed on the next run of the same SKU or on no run. The same can happen after a purchase that did not settle in time, because the next run starts while it is still working. Either way the eval fails, but the run number may be off by one.

This needs a sandbox that nothing else uses during the eval, and two targets must not share both a sandbox and a route. `runEval` rejects the second case and reports the first as sessions that belong to no run.

## What each run checks

The report lists the checks and defines every rate with its numerator and denominator. Some choices that matter:

- **The approved total is the one the harness saw and approved.** What the API says about the approval later is compared with it, and never replaces it.
- A failed check stays failed, even when a later look is fine.
- Runs that the harness could not finish count as failures and stay in the denominators.
- "Matched the expected outcome" and "ready-checkout completion" are separate rates. Only scenarios whose expected state is `confirmed` count as ready checkouts, so a correct refusal never raises completion.
- Without `scanForCards` the database check is reported as not checked, never as passed. With overlapping scenarios a database finding is given to the run that saw it first, which may be a neighbour of the one that caused it.
- Card search covers every API response body and header. It finds the documented test cards anywhere, and any other Luhn-valid number of 13 to 19 digits that stands alone or is grouped like a card. It cannot find a CVC, because three random digits look like nothing in particular. Findings and reports show the last four digits at most.
- The audit check trusts the API's `intact` for the hash values and checks numbering and links itself, because the contracts do not define how an event is hashed.

## Tests

`test/fake-browsernet.ts` is a small API and ledger that behaves as `SCENARIOS` expects until a test sabotages it. The tests prove that the harness fails for double submits (in one session, across two, and after the run), overcharges, wrong states and codes, invented orders, leaked and stored card numbers, wrong User-Agents, broken audit chains and purchases that never settle.
