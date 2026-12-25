import { BY_TEXT, type TextHelperOption, type TextHelpers, type WakeTrouble } from "@browsernet/contracts";
import { chooseWhoAnswers } from "../app/texts/actions.ts";
import { PROGRAMS, TELL_AGENT, WAKE_STEPS } from "../lib/agent-apps.ts";
import { plainText } from "../lib/text.ts";
import { ActionButton } from "./action-button.tsx";
import { CopyText } from "./copy-text.tsx";
import { Row } from "./sheet.tsx";
import { Steps } from "./steps.tsx";
import { TaskForm } from "./task-form.tsx";

const isThere = ({ isListening, canBeWoken }: TextHelperOption): boolean => isListening || canBeWoken;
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
          {agents.every(isThere) ? (
            <p>{agents.length === 1 ? "It is" : "They are"} ready, and can answer from now on.</p>
          ) : agents.some(({ app }) => app !== null) ? (
            <p>Choose it here. This page then shows what is left to do, so that it can answer whenever you text.</p>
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

/** What the owner should know about the last time, and whether the steps help. */
const TROUBLE: Record<NonNullable<TextHelperOption["app"]>, Record<WakeTrouble, { text: string; needsSteps: boolean }>> = {
  claude: {
    refused: { text: "Claude did not let BrowserNet start its task when you last texted. Turn the task on again if you have paused it, or set it up again here.", needsSteps: true },
    limit: { text: "Claude had reached its limit for one hour when you last texted. BrowserNet tries again by itself.", needsSteps: false },
    failed: { text: "Claude could not start its task when you last texted. BrowserNet tries again by itself.", needsSteps: false },
    not_told: { text: "Claude could not be reached when you last texted. Set up its task here.", needsSteps: true },
    silent: { text: "Claude started its task when you last texted, but the task has not fetched your text. Open its last run in Claude to see why. BrowserNet has to be among the connectors of the task.", needsSteps: true },
  },
  chatgpt: {
    refused: { text: "ChatGPT could not be woken when you last texted. Send it the message below again.", needsSteps: true },
    limit: { text: "ChatGPT could not be woken when you last texted. BrowserNet tries again by itself.", needsSteps: false },
    failed: { text: "ChatGPT could not be woken when you last texted. BrowserNet tries again by itself.", needsSteps: false },
    not_told: { text: "ChatGPT could not be told about your last text. Send it the message below again.", needsSteps: true },
    silent: { text: "ChatGPT was told about your last text, but has not come for it. Open that chat in ChatGPT to see why, or send the message below in a new one.", needsSteps: true },
  },
};
const AGAIN = { claude: "Set up the task in Claude again", chatgpt: "Have ChatGPT watch for your texts again" } as const;

function WakeSetup({ option, app }: { option: TextHelperOption; app: NonNullable<TextHelperOption["app"]> }) {
  return (
    <div className="way">
      <Steps steps={WAKE_STEPS[app]} of={nameOf(option)} />
      {app === "claude" && <TaskForm agentId={option.id} />}
    </div>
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
  const trouble = option.app !== null && option.trouble !== null && !option.isListening ? TROUBLE[option.app][option.trouble] : null;
  return (
    <>
      <p className="lead">
        <bdi>{nameOf(option)}</bdi>
      </p>
      {isThere(option) ? (
        <>
          {trouble !== null && <p className="callout">{trouble.text}</p>}
          <p>
            {option.canBeWoken ? "BrowserNet wakes it when you text, which can take a minute or two. After that it answers faster for a while." : "It is listening."} Your YES or NO to a price goes to BrowserNet alone, so it can never approve a purchase.
          </p>
          {option.app !== null && option.canBeWoken && (
            <details className="more" open={trouble?.needsSteps === true}>
              <summary>{AGAIN[option.app]}</summary>
              <WakeSetup option={option} app={option.app} />
            </details>
          )}
        </>
      ) : option.app !== null ? (
        <>
          <p className="callout">One thing is left to set up. This agent only works while somebody talks to it in its app, so BrowserNet has to be able to wake it when you text. Until then BrowserNet answers by simple rules.</p>
          <WakeSetup option={option} app={option.app} />
        </>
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
