import type { TextHelpers } from "@browsernet/contracts";
import { chooseWhoAnswers } from "../app/texts/actions.ts";
import { ActionButton } from "./action-button.tsx";
import { Row } from "./sheet.tsx";

/** Lets the owner decide which of their agents answers. Nothing is shown when there is none to choose. */
export function TextHelperRow({ helpers: { chosen, available } }: { helpers: TextHelpers }) {
  const [option] = available;
  if (option === undefined) return null;
  return (
    <Row label="Who answers">
      {chosen === null ? (
        <>
          <p className="lead">BrowserNet, by simple rules.</p>
          <p>
            Your own {option.name} on this computer can answer instead, and understands whole sentences. BrowserNet starts it for each text, so nothing has to stay open. It uses your Claude plan and gets no tools but BrowserNet’s.
          </p>
          {option.problem !== null && <p className="callout">{option.problem}</p>}
          <ActionButton action={chooseWhoAnswers} busy="Connecting" primary fields={{ helper: option.id }}>
            {`Let ${option.name} answer`}
          </ActionButton>
        </>
      ) : (
        <>
          <p className="lead">{option.name}, on this computer.</p>
          <p>BrowserNet starts it for each text and keeps YES, NO and STOP to itself, so it can never approve a purchase. Every answer counts towards your Claude plan.</p>
          {option.problem !== null && <p className="callout">{option.problem}</p>}
          <ActionButton action={chooseWhoAnswers} busy="Changing">
            Use simple rules instead
          </ActionButton>
        </>
      )}
    </Row>
  );
}
