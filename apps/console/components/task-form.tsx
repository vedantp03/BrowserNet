"use client";

import { useEffect, useId, useRef } from "react";
import { wakeAgentByTask } from "../app/texts/actions.ts";
import { submitting } from "./submitting.ts";
import { useAnswer } from "./use-answer.ts";

/** Takes what starts the owner's task in Claude. The token is not shown again, here either. */
export function TaskForm({ agentId }: { agentId: string }) {
  const [result, run, pending] = useAnswer(wakeAgentByTask);
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const refusal = useRef<HTMLParagraphElement>(null);
  const isSaved = result?.kind === "done" && !pending;
  const isRefused = result?.kind === "refused" && !pending;
  // What was refused stays, so that it can be corrected. What was saved is not to stay on the screen.
  useEffect(() => {
    if (isSaved) form.current?.reset();
  }, [isSaved]);
  // The button could not be used in between, so the browser has forgotten where they were.
  useEffect(() => {
    if (isRefused) refusal.current?.focus();
  }, [isRefused]);
  return (
    <form ref={form} action={run} onSubmit={submitting(run)} className="task-form">
      <input type="hidden" name="agentId" value={agentId} />
      <div className="field">
        <label htmlFor={`${id}-token`}>Token</label>
        <input id={`${id}-token`} name="token" type="password" readOnly={pending} maxLength={4_000} autoComplete="off" placeholder="sk-ant-…" />
      </div>
      <div className="field">
        <label htmlFor={`${id}-address`}>Link to the task</label>
        <input id={`${id}-address`} name="address" type="text" readOnly={pending} maxLength={4_000} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="https://claude.ai/code/routines/trig_…" />
      </div>
      <button type="submit" className="button button-primary" disabled={pending}>
        {pending ? "Starting it once" : "Try it and save"}
      </button>
      <div role="alert">
        {isRefused && (
          <p ref={refusal} tabIndex={-1} className="callout">
            {result.message}
          </p>
        )}
      </div>
      <div role="status">{isSaved && <p className="lead">Saved. Your agent answers from now on whenever you text.</p>}</div>
      <p className="note">BrowserNet starts the task once to see whether it works. The token can only start this one task. BrowserNet keeps it encrypted, and you can delete it in Claude at any time. If you lose it, make a new one in the task’s API trigger.</p>
    </form>
  );
}
