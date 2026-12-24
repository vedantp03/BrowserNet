"use client";

import { type FormEvent, startTransition } from "react";

/**
 * Runs the action without React's reset of the form, so that what was typed or chosen stays and can be corrected. The
 * fields keep their own values, because one that React fills loses what was typed before the scripts were there.
 */
export function submitting(run: (form: FormData) => void) {
  return (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const { nativeEvent, currentTarget } = event;
    // The button that was pressed can have a value too.
    const form = new FormData(currentTarget, nativeEvent instanceof SubmitEvent ? nativeEvent.submitter : null);
    startTransition(() => run(form));
  };
}
