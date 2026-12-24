"use client";

import { useId } from "react";
import { makeKey } from "../app/connections/actions.ts";
import { CopyText } from "./copy-text.tsx";
import { submitting } from "./submitting.ts";
import { useAnswer } from "./use-answer.ts";

/** Makes a key and shows it this one time. BrowserNet itself only keeps a hash of it. */
export function KeyMaker({ kind, appName }: { kind: "desktop" | "bearer"; appName: string }) {
  const [result, run, pending] = useAnswer(makeKey);
  const id = useId();

  if (result?.kind === "done") {
    return (
      <div className="key">
        <p className="callout">Copy this now. The key in it is not shown again.</p>
        <CopyText text={result.value} label={kind === "desktop" ? "Claude Desktop settings" : "Header with the key"} />
        <p className="note">Anyone who has this key can ask for purchases in your name. It can never approve one.</p>
      </div>
    );
  }
  return (
    <form action={run} onSubmit={submitting(run)} className="field-row">
      <input type="hidden" name="kind" value={kind} />
      <div className="field">
        <label htmlFor={id}>Name for this agent</label>
        <input id={id} name="name" type="text" defaultValue={appName} readOnly={pending} maxLength={60} required autoComplete="off" />
      </div>
      <button type="submit" className="button" disabled={pending}>
        {pending ? "Making a key" : "Make a key"}
      </button>
      <div role="alert">{result?.kind === "refused" && <p className="callout">{result.message}</p>}</div>
    </form>
  );
}
