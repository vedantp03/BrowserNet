"use client";

import { connectThePhone } from "../app/texts/actions.ts";
import { submitting } from "./submitting.ts";
import { useAnswer } from "./use-answer.ts";

/** What was typed stays when it was not accepted, so that it can be corrected. */
export function PhoneForm() {
  const [result, run, pending] = useAnswer(connectThePhone);
  return (
    <form action={run} onSubmit={submitting(run)} className="phone-form">
      <div className="field-row">
        <div className="field">
          <label htmlFor="phone-owner">Your phone number</label>
          <input id="phone-owner" name="owner" type="text" readOnly={pending} required maxLength={320} autoComplete="tel" autoCapitalize="none" spellCheck={false} placeholder="+1 415 555 0100" />
        </div>
        <button type="submit" className="button button-primary" disabled={pending}>
          {pending ? "Connecting" : "Connect my phone"}
        </button>
        <div role="alert">{result?.kind === "refused" && <p className="callout">{result.message}</p>}</div>
      </div>
      <p className="note">A YES from this number approves a purchase. Outside the US and Canada, start with + and your country code. If your iPhone sends from your Apple Account email, write that instead.</p>
    </form>
  );
}
