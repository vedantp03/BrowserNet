import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { describeProblem, type Problem } from "../lib/copy.ts";
import { PATH_HEADER, SIGN_IN_PATH, signInAddress } from "../lib/session.ts";
import { RefreshButton } from "./refresh-button.tsx";

export async function ProblemPage({ problem }: { problem: Problem }) {
  // The browser has a session that has ended.
  if (problem.kind === "signed_out") redirect(signInAddress(SIGN_IN_PATH, (await headers()).get(PATH_HEADER)));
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
