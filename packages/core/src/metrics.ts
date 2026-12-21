import type { Metrics } from "@browsernet/contracts";
import type { StateCount } from "./store.ts";

/** All three rates are shares of the purchases that were submitted. */
export function summarize(states: StateCount[], medianApprovalToConfirmedMs: number | null): Metrics {
  const total = (matches: (row: StateCount) => boolean): number => states.filter(matches).reduce((sum, row) => sum + row.count, 0);
  const byState: Record<string, number> = {};
  const byFailure: Record<string, number> = {};
  for (const { state, failureCode, count } of states) {
    byState[state] = (byState[state] ?? 0) + count;
    if (state === "failed" && failureCode !== null) byFailure[failureCode] = (byFailure[failureCode] ?? 0) + count;
  }
  const submitted = total((row) => row.submitted);
  const rate = (matches: (row: StateCount) => boolean): number | null => (submitted === 0 ? null : total((row) => row.submitted && matches(row)) / submitted);
  return {
    purchases: total(() => true),
    byState,
    byFailure,
    submitted,
    confirmedCompletionRate: rate((row) => row.state === "confirmed"),
    cancelRate: rate((row) => row.state === "cancelled"),
    unknownOutcomeRate: rate((row) => row.state === "handed_off" && row.handoffReason === "OUTCOME_UNKNOWN"),
    medianApprovalToConfirmedMs,
  };
}
