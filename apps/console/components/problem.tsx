import { describeProblem, type Problem } from "../lib/copy.ts";
import { RefreshButton } from "./refresh-button.tsx";

export function ProblemPage({ problem }: { problem: Problem }) {
  const { title, sentence, steps } = describeProblem(problem);
  return (
    <>
      <header className="page-head">
        <h1>{title}</h1>
        <p className="lede">{sentence}</p>
      </header>
      <ol className="steps">
        {steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <RefreshButton primary>Try again</RefreshButton>
    </>
  );
}
