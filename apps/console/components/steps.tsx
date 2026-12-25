import type { SetupStep } from "../lib/agent-apps.ts";
import { CopyText } from "./copy-text.tsx";

/** What to do in another app, one after the other. `of` tells its copy buttons apart from those of other lists. */
export function Steps({ steps, of }: { steps: SetupStep[]; of: string }) {
  return (
    <ol className="steps">
      {steps.map(({ text, copy, link }) => (
        <li key={text}>
          <p>{text}</p>
          {copy !== undefined && <CopyText text={copy} label={`${of}: ${text.replace(/:$/, "")}`} />}
          {link !== undefined && (
            <a className="button" href={link.href} {...(link.href.startsWith("https://") && { target: "_blank", rel: "noopener noreferrer" })}>
              {link.label}
            </a>
          )}
        </li>
      ))}
    </ol>
  );
}
