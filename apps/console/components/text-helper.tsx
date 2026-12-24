import { BY_TEXT, type TextHelperOption, type TextHelpers } from "@browsernet/contracts";
import { chooseWhoAnswers } from "../app/texts/actions.ts";
import { PROGRAMS, TELL_AGENT } from "../lib/agent-apps.ts";
import { plainText } from "../lib/text.ts";
import { ActionButton } from "./action-button.tsx";
import { CopyText } from "./copy-text.tsx";
import { Row } from "./sheet.tsx";

const nameOf = ({ name }: TextHelperOption): string => plainText(name, 60);
/** Whether BrowserNet's own program connected it, which has nothing to be told in. The owner may have changed the name. */
const isFromProgram = ({ name }: TextHelperOption): boolean => name.endsWith(BY_TEXT);

/** The ways to have an agent of one's own answer. `command` starts one on another computer than BrowserNet's. */
function Choices({ options, command }: { options: TextHelperOption[]; command: string | null }) {
  const programs = options.filter(({ kind }) => kind === "program");
  const agents = options.filter(({ kind }) => kind === "agent");
  return (
    <>
      {programs.length > 0 && (
        <div className="way">
          <p>BrowserNet can start {programs.length === 1 ? "this agent" : "one of these agents"} on this computer for each text, so nothing has to stay open. It uses your own plan there, and gets no tools but BrowserNet’s.</p>
          {programs.map((option) => (
            <ActionButton key={option.id} action={chooseWhoAnswers} busy="Connecting" primary fields={{ helper: option.id }}>
              {`Let ${nameOf(option)} answer`}
            </ActionButton>
          ))}
          {programs.map(({ id, problem }) => problem !== null && <p key={id} className="callout">{problem}</p>)}
        </div>
      )}
      {command !== null && (
        <div className="way">
          <h3>{PROGRAMS}</h3>
          <p>Run this in a terminal on your computer, and choose Connect on the page that opens. Your agent answers for as long as it runs, on your own plan and with no tools but BrowserNet’s.</p>
          <CopyText text={command} label="Let an agent on your computer answer" />
          <p className="note">On a Mac or Linux, with Node 22 or newer. To let another one of these answer, stop it there with Ctrl+C and run this again. It asks which one you want.</p>
        </div>
      )}
      {agents.length > 0 && (
        <div className="way">
          <h3>An agent that is already connected</h3>
          {agents.every(({ isListening }) => isListening) ? (
            <p>{agents.length === 1 ? "It is" : "They are"} listening, and can answer at once.</p>
          ) : command !== null && agents.every(isFromProgram) ? (
            <p>Choose it here, and start it again with the command above.</p>
          ) : (
            <p>Choose it here. Then tell it in its own app: “{TELL_AGENT}”. It answers for as long as it listens, and a chat app may stop that by itself after a while.</p>
          )}
          <div className="actions">
            {agents.map((option) => (
              <ActionButton key={option.id} action={chooseWhoAnswers} busy="Choosing" fields={{ helper: option.id }}>
                {`Choose ${nameOf(option)}`}
              </ActionButton>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

function Chosen({ option, command }: { option: TextHelperOption; command: string | null }) {
  if (option.kind === "program") {
    return (
      <>
        <p className="lead">{nameOf(option)}, on this computer.</p>
        <p>BrowserNet starts it for each text. Your YES or NO to a price goes to BrowserNet alone, so it can never approve a purchase. Every answer counts towards your own plan.</p>
        {option.problem !== null && <p className="callout">{option.problem}</p>}
      </>
    );
  }
  return (
    <>
      <p className="lead">
        <bdi>{nameOf(option)}</bdi>
      </p>
      {option.isListening ? (
        <p>It is listening. Your YES or NO to a price goes to BrowserNet alone, so it can never approve a purchase.</p>
      ) : (
        <>
          <p className="callout">It is not listening right now, so BrowserNet answers by simple rules until it is back.</p>
          {command !== null && isFromProgram(option) ? (
            <>
              <p>Run this again on the computer that it answers from:</p>
              <CopyText text={command} label="Start your agent again" />
            </>
          ) : (
            <p>Tell it in its own app: “{TELL_AGENT}”.</p>
          )}
        </>
      )}
    </>
  );
}

/** Lets the owner decide which of their agents answers. Nothing is shown when there is none to choose. */
export function TextHelperRow({ helpers: { chosen, available }, command }: { helpers: TextHelpers; command: string | null }) {
  if (available.length === 0 && command === null) return null;
  const current = available.find(({ id }) => id === chosen);
  if (current === undefined) {
    return (
      <Row label="Who answers">
        <p className="lead">BrowserNet, by simple rules.</p>
        <p>Your own agent can answer instead, and understands whole sentences. Your YES or NO to a price still goes to BrowserNet alone, so it can never approve a purchase.</p>
        <Choices options={available} command={command} />
      </Row>
    );
  }
  const others = available.filter((option) => option !== current);
  return (
    <Row label="Who answers">
      <Chosen option={current} command={command} />
      <ActionButton action={chooseWhoAnswers} busy="Changing">
        Use simple rules instead
      </ActionButton>
      {(others.length > 0 || command !== null) && (
        <details className="more">
          <summary>Let another agent answer</summary>
          <Choices options={others} command={command} />
        </details>
      )}
    </Row>
  );
}
