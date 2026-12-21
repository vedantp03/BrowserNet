# Working in this repo

Read `docs/ARCHITECTURE.md` and `packages/contracts/src` before you write code.

- Work only inside the directory you were given. If a contract or the architecture document is wrong or missing something, say so in your final report instead of editing it or working around it silently.
- Several agents share this checkout. Do not run `git`, `npm install`, or anything that writes to the root. If you need a dependency, use what is installed or ask in your report.
- TypeScript, ESM, strict. Import with `.ts` extensions inside a package and `@browsernet/<name>` across packages. Node runs the source through `tsx`; there is no build step.
- Use erasable syntax only: no enums, no parameter properties, no namespaces.
- No `any`, no non-null assertions, no unexplained casts. Validate everything that crosses a process or network boundary with zod.
- Comments explain constraints that the code cannot show. Do not narrate.
- Tests use Vitest in `test/*.test.ts`. Use port 0, temporary directories and injected clocks so that suites run at the same time. No fixed sleeps when a condition can be awaited. Every process, server and browser that a test starts must be closed.
- Type-check your own package with `npx tsc --noEmit -p <your directory>/tsconfig.json`; create that file extending the root one. Run your own tests with `npx vitest run <your directory>`.
- Never weaken a safety rule, a test or a scenario expectation to get a pass.
