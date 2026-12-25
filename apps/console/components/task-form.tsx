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
  const isSaved = result?.kind === "done" && !pending;
  // What was refused stays, so that it can be corrected. What was saved is not to stay on the screen.
  useEffect(() => {
    if (isSaved) form.current?.reset();
  }, [isSaved]);
  return (
    <form ref={form} action={run} onSubmit={submitting(run)} className="task-form">
      <input type="hidden" name="agentId" value={agentId} />
      <div className="field">
        <label htmlFor={`${id}-token`}>Token</label>
        <input id={`${id}-token`} name="token" type="password" readOnly={pending} maxLength={4_000} autoComplete="off" placeholder="sk-ant-…" />
      </div>
      <div className="field">
        <label htmlFor={`${id}-address`}>Fire URL</label>
        <input id={`${id}-address`} name="address" type="text" readOnly={pending} maxLength={4_000} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="https://api.anthropic.com/…/fire" />
      </div>
      <button type="submit" className="button button-primary" disabled={pending}>
        {pending ? "Starting it once" : "Try it and save"}
      </button>
      <div role="alert">{result?.kind === "refused" && !pending && <p className="callout">{result.message}</p>}</div>
      <div role="status">{isSaved && <p className="lead">Saved. The task has started once, and BrowserNet starts it from now on when you text.</p>}</div>
      <p className="note">BrowserNet starts the task once to see whether it works. The token can only start this one task. BrowserNet keeps it encrypted, and you can delete it in Claude at any time. Should it get lost, open the menu next to the task’s name in Claude and choose Edit. Regenerate, next to the token, makes a new one.</p>
    </form>
  );
}
