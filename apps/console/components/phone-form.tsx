"use client";

import { useActionState, useState } from "react";
import { connectThePhone } from "../app/texts/actions.ts";

/** What was typed stays when it was not accepted, so that it can be corrected. */
export function PhoneForm() {
  const [owner, setOwner] = useState("");
  const [result, run, pending] = useActionState(connectThePhone, null);
  return (
    <form action={run} className="phone-form">
      <div className="field-row">
        <div className="field">
          <label htmlFor="phone-owner">Your phone number</label>
          <input id="phone-owner" name="owner" type="text" value={owner} onChange={(event) => setOwner(event.target.value)} readOnly={pending} required maxLength={320} autoComplete="tel" autoCapitalize="none" spellCheck={false} placeholder="+1 415 555 0100" />
        </div>
        <button type="submit" className="button button-primary" disabled={pending}>
          {pending ? "Connecting" : "Connect my phone"}
        </button>
        <div role="alert">{result?.kind === "refused" && <p className="callout">{result.message}</p>}</div>
      </div>
      <p className="note">A YES from this number approves a purchase. If your iPhone sends from your Apple Account email, write that instead.</p>
    </form>
  );
}
