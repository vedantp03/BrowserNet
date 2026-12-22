"use client";

import { useActionState, useState } from "react";
import { connectThePhone } from "../app/texts/actions.ts";

const EMPTY = { projectId: "", apiKey: "", owner: "" };

/** What was typed stays when it was not accepted, so that one mistake does not cost all three. */
export function PhoneForm() {
  const [values, setValues] = useState(EMPTY);
  const [result, run, pending] = useActionState(connectThePhone, null);
  const field = (name: keyof typeof EMPTY) => ({
    id: `phone-${name}`,
    name,
    value: values[name],
    onChange: (event: { target: { value: string } }) => setValues((before) => ({ ...before, [name]: event.target.value })),
    readOnly: pending,
    required: true,
    autoCapitalize: "none",
    spellCheck: false,
  });
  return (
    <form action={run} className="fields">
      <div className="field">
        <label htmlFor="phone-projectId">Project ID</label>
        <input {...field("projectId")} type="text" maxLength={200} autoComplete="off" placeholder="pho_prj_..." />
      </div>
      <div className="field">
        <label htmlFor="phone-apiKey">API key</label>
        {/* A password manager would otherwise offer the console's own password here. */}
        <input {...field("apiKey")} type="password" maxLength={1_000} autoComplete="new-password" />
      </div>
      <div className="field">
        <label htmlFor="phone-owner">The number you text from</label>
        <input {...field("owner")} type="text" maxLength={500} autoComplete="tel" placeholder="+1 415 555 0100" />
        <p className="note">A YES from this number approves a purchase. If your iPhone sends from your Apple Account email, write that instead.</p>
      </div>
      <div role="alert">{result?.kind === "refused" && <p className="callout">{result.message}</p>}</div>
      <button type="submit" className="button button-primary" disabled={pending}>
        {pending ? "Connecting" : "Connect my phone"}
      </button>
    </form>
  );
}
