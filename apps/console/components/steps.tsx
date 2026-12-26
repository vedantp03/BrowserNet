import type { SetupStep } from "../lib/agent-apps.ts";
import { CopyText } from "./copy-text.tsx";

/** Nobody has to read a text like this before they copy it, so only its beginning shows. */
const LONG = 250;

/** What to do in another app, one after the other. `of` tells its copy buttons apart from those of other lists. */
export function Steps({ steps, of }: { steps: SetupStep[]; of: string }) {
  return (
    <ol className="steps">
      {steps.map(({ text, list, copy, link, onPhone }) => (
        <li key={text}>
          <p>{text}</p>
          {list !== undefined && (
            <ul>
              {list.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          )}
          {copy !== undefined && <CopyText text={copy} label={`${of}: ${text.replace(/:$/, "")}`} isLong={copy.length > LONG} />}
          {link !== undefined && (
            <a className="button" href={link.href} {...(link.href.startsWith("https://") && { target: "_blank", rel: "noopener noreferrer" })}>
              {link.label}
            </a>
          )}
          {onPhone !== undefined && <p className="only-touch note">{onPhone}</p>}
        </li>
      ))}
    </ol>
  );
}
