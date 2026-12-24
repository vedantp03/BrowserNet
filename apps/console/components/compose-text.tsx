"use client";

import { useEffect, useRef } from "react";
import { textBrowserNet } from "../app/texts/actions.ts";
import { UNCLEAR } from "../lib/unclear.ts";
import { submitting } from "./submitting.ts";
import { useAnswer } from "./use-answer.ts";

/** `seen` is the latest message on the page. */
export function ComposeText({ seen }: { seen: string | null }) {
  const [result, run, pending] = useAnswer(textBrowserNet, UNCLEAR.text);
  const form = useRef<HTMLFormElement>(null);
  // What was typed stays when it was not sent.
  useEffect(() => {
    if (result?.kind === "done") form.current?.reset();
  }, [result]);
  return (
    <form ref={form} action={run} onSubmit={submitting(run)} className="compose">
      <label htmlFor="text" className="visually-hidden">
        Your text
      </label>
      <input type="hidden" name="seen" value={seen ?? ""} />
      {/* Read-only rather than disabled while it is sent, so that it keeps the focus. */}
      <input id="text" name="text" type="text" readOnly={pending} maxLength={500} required autoComplete="off" placeholder="Text BrowserNet" />
      <button type="submit" className="button button-primary" disabled={pending}>
        Send
      </button>
      <div role="alert">{result?.kind === "refused" && <p className="callout">{result.message}</p>}</div>
    </form>
  );
}
