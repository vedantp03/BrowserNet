"use client";

import { useActionState, useState } from "react";
import { textBrowserNet } from "../app/texts/actions.ts";
import type { ActionResult } from "../lib/connections.ts";

export function ComposeText() {
  const [text, setText] = useState("");
  const [result, run, pending] = useActionState(async (previous: ActionResult | null, form: FormData) => {
    const answer = await textBrowserNet(previous, form);
    // What was typed stays when it was not sent.
    if (answer.kind === "done") setText("");
    return answer;
  }, null);
  return (
    <form action={run} className="compose">
      <label htmlFor="text" className="visually-hidden">
        Your text
      </label>
      {/* Read-only rather than disabled while it is sent, so that it keeps the focus. */}
      <input id="text" name="text" type="text" value={text} onChange={(event) => setText(event.target.value)} readOnly={pending} maxLength={500} required autoComplete="off" placeholder="Text BrowserNet" />
      <button type="submit" className="button button-primary" disabled={pending}>
        Send
      </button>
      <div role="alert">{result?.kind === "refused" && <p className="callout">{result.message}</p>}</div>
    </form>
  );
}
