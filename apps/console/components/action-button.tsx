"use client";

import type { ActionResult } from "../lib/connections.ts";
import { useAnswer } from "./use-answer.ts";
import { useIsReady } from "./use-is-ready.ts";

interface Props {
  action: (previous: ActionResult | null, form: FormData) => Promise<ActionResult>;
  children: string;
  /** Shown while it runs. */
  busy: string;
  primary?: boolean;
  fields?: Readonly<Record<string, string>>;
  /** Tells buttons with the same words apart for a screen reader. */
  label?: string;
  /** Asked before anything that is hard to take back. It also stops a double click from hitting what moves into its place. */
  confirm?: string;
}

/** A button that does one thing on the server, and says why when it could not. */
export function ActionButton({ action, children, busy, primary = false, fields = {}, label, confirm }: Props) {
  const [result, run, pending] = useAnswer(action);
  const isReady = useIsReady();
  return (
    <form
      action={run}
      className="action"
      onSubmit={(event) => {
        if (confirm !== undefined && !window.confirm(confirm)) event.preventDefault();
      }}
    >
      {Object.entries(fields).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <button type="submit" className={primary ? "button button-primary" : "button"} disabled={pending || (confirm !== undefined && !isReady)} {...(label !== undefined && { "aria-label": label })}>
        {pending ? busy : children}
      </button>
      {confirm !== undefined && (
        <noscript>
          <p className="note">This button needs JavaScript, because it asks you once more before it does anything.</p>
        </noscript>
      )}
      <div role="alert">{result?.kind === "refused" && <p className="callout">{result.message}</p>}</div>
    </form>
  );
}
