"use client";

import { useEffect, useRef, useState } from "react";
import { answer } from "../app/connect/[id]/actions.ts";
import { submitting } from "./submitting.ts";
import { useAnswer } from "./use-answer.ts";
import { useIsReady } from "./use-is-ready.ts";

interface EarlierAgent {
  id: string;
  name: string;
  /** When it was connected or disconnected, in words. */
  since: string;
  /** The app asks from somewhere this agent has never signed in from. */
  isNewPlace: boolean;
}

/**
 * All names are already cleaned. `answering` is who answers the owner's texts now. It is left out for an app
 * that asks for the texts itself, because connecting it is a yes to that.
 */
export function Consent({ request, answering }: { request: { id: string; appName: string; canBeWoken: boolean; earlier: EarlierAgent[] }; answering?: { id: string; name: string } | null }) {
  const [result, run, pending] = useAnswer(answer);
  const [choice, setChoice] = useState("new");
  const [wantsAnswers, setWantsAnswers] = useState<boolean | null>(null);
  const isReady = useIsReady();
  const done = useRef<HTMLDivElement>(null);
  const outcome = result?.kind === "done" ? result.value : null;

  useEffect(() => {
    if (outcome === null) return;
    done.current?.focus();
    // The app may be a website, a program on this computer or an app with its own kind of address.
    window.location.assign(outcome.returnTo);
  }, [outcome]);

  if (outcome !== null) {
    return (
      <div ref={done} tabIndex={-1} role="status" className="decision">
        <p className="lead">{outcome.connected ? `Almost done. Taking you back to ${request.appName}.` : `Nothing was connected. Taking you back to ${request.appName}.`}</p>
        <p>
          If nothing happens, <a href={outcome.returnTo}>go back to the app</a>. You can close this page afterwards.
        </p>
      </div>
    );
  }

  const { earlier } = request;
  const chosen = earlier.find(({ id }) => id === choice);
  return (
    <form action={run} onSubmit={submitting(run)} className="decision">
      <input type="hidden" name="requestId" value={request.id} />
      {earlier.length > 0 && (
        <fieldset className="choices">
          <legend>Is this an agent you already know?</legend>
          <label>
            <input type="radio" name="agent" value="new" checked={choice === "new"} onChange={() => setChoice("new")} />
            <span>No, it is a new one</span>
          </label>
          {earlier.map(({ id, name, since, isNewPlace }) => (
            <label key={id}>
              {/* Choosing this one brings up a warning, which needs the scripts. */}
              <input type="radio" name="agent" value={id} checked={choice === id} onChange={() => setChoice(id)} disabled={isNewPlace && !isReady} />
              <span>
                Yes, it is {name}
                <span className="note">
                  {since}. This app would see everything that agent has asked for.
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {chosen?.isNewPlace && (
        <p role="status" className="callout">
          {chosen.name} has never connected from here before. Any app can use its name. Only choose it if you are sure that this is the same one.
        </p>
      )}
      {choice === "new" && (
        <div className="field">
          <label htmlFor="agent-name">Name for this agent</label>
          <input id="agent-name" name="name" type="text" defaultValue={request.appName} maxLength={60} required autoComplete="off" />
          <p className="note">You see it beside every purchase that this agent asks for.</p>
        </div>
      )}
      {answering !== undefined && (
        <fieldset className="choices">
          <legend>Your texts</legend>
          <input type="hidden" name="asksAboutTexts" value="yes" />
          <label>
            <input type="checkbox" name="answersTexts" value="yes" checked={wantsAnswers ?? (answering === null ? request.canBeWoken : answering.id === choice)} onChange={(event) => setWantsAnswers(event.target.checked)} />
            <span>
              Let it answer my texts
              <span className="note">
                It gets what you text to BrowserNet, and answers questions about what it finds. Your YES or NO to a price goes to BrowserNet alone.
                {!request.canBeWoken && " This app can only do that while you keep it waiting for them. The Texts page has ways that need nothing open."}
                {answering !== null && answering.id !== choice && (
                  <>
                    {" "}
                    <bdi>{answering.name}</bdi> answers now, and would stop.
                  </>
                )}
              </span>
            </span>
          </label>
        </fieldset>
      )}
      <div role="alert">{result?.kind === "refused" && <p className="callout">{result.message}</p>}</div>
      {/* Only a script can lead back to the app, and an answer that does not get there is lost. */}
      <noscript>
        <p className="callout">This page needs JavaScript, because it leads you back to the app afterwards.</p>
      </noscript>
      <div className="actions">
        <button type="submit" name="answer" value="connect" className="button button-primary" disabled={pending || !isReady}>
          {pending ? "Connecting" : "Connect"}
        </button>
        <button type="submit" name="answer" value="decline" className="button" disabled={pending || !isReady} formNoValidate>
          Do not connect
        </button>
      </div>
    </form>
  );
}
