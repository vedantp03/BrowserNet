import type { ActionResult } from "./connections.ts";
import { type ApiSource, refused, run } from "./connections.ts";
import type { HeaderReader } from "./request-guard.ts";

export const signOut = (headers: HeaderReader, source: ApiSource): Promise<ActionResult> => run(headers, source, (api) => api.signOut(), () => null);
export const signOutElsewhere = (headers: HeaderReader, source: ApiSource): Promise<ActionResult> => run(headers, source, (api) => api.signOutElsewhere(), () => null);
/** The field that says how many purchases were under way when the owner was asked. */
export const UNDER_WAY_FIELD = "underWay";

/** Only when the owner was asked about what is under way now. They may have approved something by text since then. */
export async function deleteAccount(headers: HeaderReader, form: FormData, source: ApiSource): Promise<ActionResult> {
  const now = await run(headers, source, (api) => api.account(), ({ underWay }) => String(underWay));
  if (now.kind === "refused") return now;
  if (form.get(UNDER_WAY_FIELD) !== now.value) return refused("One of your purchases has changed since this page was loaded. Nothing was deleted. Read the question again.");
  return run(headers, source, (api) => api.deleteAccount(), () => null);
}
