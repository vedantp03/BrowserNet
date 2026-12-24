/** Why something failed, for whoever runs BrowserNet. Several addresses of one server fail together, and `fetch` puts what matters underneath. */
export function reasonOf(error: unknown): string {
  if (error instanceof AggregateError && error.message === "") return reasonOf(error.errors[0]);
  if (!(error instanceof Error)) return "unknown reason";
  return error instanceof TypeError && error.message === "fetch failed" && error.cause !== undefined ? reasonOf(error.cause) : error.message;
}
