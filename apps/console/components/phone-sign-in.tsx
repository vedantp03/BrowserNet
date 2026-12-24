"use client";

import { type FormEvent, startTransition, useActionState } from "react";
import { askForCode, askForNewCode, signIn } from "../app/sign-in/actions.ts";
import { formatCountdown } from "../lib/format.ts";
import { useRemaining } from "./use-remaining.ts";

function Alert({ result, id }: { result: Awaited<ReturnType<typeof signIn>> | null; id?: string }) {
  return <div role="alert" id={id}>{result?.kind === "refused" && <p className="callout">{result.message}</p>}</div>;
}

/**
 * Runs the action without React's reset of the form, so that what was typed stays and can be corrected. The fields
 * keep their own values, because one that React fills loses what was typed before the scripts were there.
 */
function submitting(run: (form: FormData) => void) {
  return (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    startTransition(() => run(form));
  };
}

export function AskForCode({ next, invitation }: { next: string; invitation: string }) {
  const [result, run, pending] = useActionState(askForCode, null);
  const invitationField = (
    <div className="field">
      <label htmlFor="invitation">Your invitation</label>
      <input id="invitation" name="invitation" type="text" defaultValue={invitation} readOnly={pending} maxLength={60} autoComplete="off" autoCapitalize="none" spellCheck={false} />
    </div>
  );
  return (
    <form action={run} onSubmit={submitting(run)} className="sign-in">
      <input type="hidden" name="next" value={next} />
      <div className="field">
        <label htmlFor="phone">Your phone number</label>
        <input id="phone" name="phone" type="text" readOnly={pending} required maxLength={254} autoComplete="tel" autoCapitalize="none" spellCheck={false} placeholder="+1 415 555 0100" aria-describedby="phone-note ask-problem" />
        <p className="note" id="phone-note">
          It has to use iMessage. If your iPhone sends from your Apple Account email, write that instead.
        </p>
      </div>
      {invitation !== "" ? (
        invitationField
      ) : (
        <details className="more">
          <summary>New here? Enter your invitation</summary>
          {invitationField}
        </details>
      )}
      <Alert result={result} id="ask-problem" />
      <button type="submit" className="button button-primary" disabled={pending}>
        {pending ? "One moment" : "Continue"}
      </button>
    </form>
  );
}

export function EnterCode({ next }: { next: string }) {
  const [result, run, pending] = useActionState(signIn, null);
  return (
    <form action={run} onSubmit={submitting(run)} className="sign-in">
      <input type="hidden" name="next" value={next} />
      <div className="field">
        <label htmlFor="code">The code</label>
        <input id="code" name="code" type="text" className="code" readOnly={pending} required maxLength={40} inputMode="numeric" autoComplete="one-time-code" autoFocus aria-describedby="code-problem" />
      </div>
      <Alert result={result} id="code-problem" />
      <button type="submit" className="button button-primary" disabled={pending}>
        {pending ? "Signing in" : "Sign in"}
      </button>
    </form>
  );
}

/** The phone is not to be flooded, so this waits until another code can be sent. */
export function NewCode({ resendAt, now }: { resendAt: string; now: number }) {
  const [result, run, pending] = useActionState(askForNewCode, null);
  const wait = useRemaining(resendAt, now);
  return (
    <form action={run} className="action">
      <button type="submit" className="button" disabled={pending || wait > 0}>
        {pending ? "Sending" : "Send a new code"}
        {/* Every second would be too much for a screen reader. The button says it when it is reached. */}
        {wait > 0 && <span className="wait">{` in ${formatCountdown(wait + 999)}`}</span>}
      </button>
      <Alert result={result} />
    </form>
  );
}
