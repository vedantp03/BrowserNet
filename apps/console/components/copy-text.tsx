"use client";

import { useEffect, useState } from "react";
import { unbroken } from "./unbroken.tsx";

/** Text to copy as it is, with a button that does it. */
export function CopyText({ text, label, isLong = false }: { text: string; label: string; isLong?: boolean }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2_500);
    return () => clearTimeout(timer);
  }, [state]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
  };

  return (
    <div className={isLong ? "copy copy-long" : "copy"}>
      <pre tabIndex={0} aria-label={label}>
        <code>{unbroken(text)}</code>
      </pre>
      <button type="button" className="button button-small" onClick={copy} aria-label={`Copy: ${label}`}>
        {state === "copied" ? "Copied" : state === "failed" ? "Select it" : "Copy"}
      </button>
      {/* The name of the button stays, so a screen reader hears it from here. */}
      <span role="status" className="visually-hidden">
        {state === "copied" ? "Copied" : state === "failed" ? "It could not be copied. Select the text instead." : ""}
      </span>
    </div>
  );
}
