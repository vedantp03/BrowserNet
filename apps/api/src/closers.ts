export type Closer = () => Promise<void>;

/** Closes in reverse order of opening, and carries on past a failure so that nothing is left running. */
export async function closeAll(closers: Closer[]): Promise<void> {
  const errors: unknown[] = [];
  for (const close of closers.toReversed()) {
    try {
      await close();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "Some parts of BrowserNet did not close cleanly");
}
