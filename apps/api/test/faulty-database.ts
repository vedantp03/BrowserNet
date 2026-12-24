import type { Database } from "@browsernet/core";

export interface Fault {
  /** The statement that it happens to, and what the parameters have to contain. */
  statement: RegExp;
  parameters?: RegExp;
  /** Whether everything is done and only the answer to the commit gets lost. */
  afterCommit?: boolean;
}

/** Does what `database` does, except for the next transaction that one of `faults` applies to. Each happens once. */
export function faulty(database: Database) {
  const faults: Fault[] = [];
  function strikes(statement: string, parameters: unknown, afterCommit: boolean): boolean {
    const at = faults.findIndex((fault) => (fault.afterCommit ?? false) === afterCommit && fault.statement.test(statement) && (fault.parameters ?? /^/).test(JSON.stringify(parameters ?? [])));
    if (at >= 0) faults.splice(at, 1);
    return at >= 0;
  }
  const broken = (): Error => new Error("Connection terminated unexpectedly");
  const wrapped: Database = {
    ...database,
    async transaction(work) {
      let isAnswerLost = false;
      const result = await database.transaction((sql) =>
        work({
          async query(statement, parameters) {
            if (strikes(statement, parameters, false)) throw broken();
            if (strikes(statement, parameters, true)) isAnswerLost = true;
            return sql.query(statement, parameters);
          },
        }),
      );
      if (isAnswerLost) throw broken();
      return result;
    },
  };
  return { database: wrapped, faults };
}
