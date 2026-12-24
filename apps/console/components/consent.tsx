"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { answer } from "../app/connect/[id]/actions.ts";
import { formatDayTime } from "../lib/format.ts";
import { useIsReady } from "./use-is-ready.ts";

interface EarlierAgent {
  id: string;
  name: string;
  connectedAt: string;
  disconnectedAt: string | null;
  /** The app asks from somewhere this agent has never signed in from. */
  isNewPlace: boolean;
}

/** `appName` and the names of earlier agents are already cleaned. */
export function Consent({ request }: { request: { id: string; appName: string; earlier: EarlierAgent[] } }) {
  const [result, run, pending] = useActionState(answer, null);
  const [choice, setChoice] = useState("new");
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
    <form action={run} className="decision">
      <input type="hidden" name="requestId" value={request.id} />
      {earlier.length > 0 && (
        <fieldset className="choices">
          <legend>Is this an agent you already know?</legend>
          <label>
            <input type="radio" name="agent" value="new" checked={choice === "new"} onChange={() => setChoice("new")} />
            <span>No, it is a new one</span>
          </label>
          {earlier.map(({ id, name, connectedAt, disconnectedAt, isNewPlace }) => (
            <label key={id}>
              {/* Choosing this one brings up a warning, which needs the scripts. */}
              <input type="radio" name="agent" value={id} checked={choice === id} onChange={() => setChoice(id)} disabled={isNewPlace && !isReady} />
              <span>
                Yes, it is {name}
                <span className="note">
                  {disconnectedAt === null ? `Connected on ${formatDayTime(connectedAt)}` : `Disconnected on ${formatDayTime(disconnectedAt)}`}. This app would see everything that agent has asked for.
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
      <div role="alert">{result?.kind === "refused" && <p className="callout">{result.message}</p>}</div>
      <div className="actions">
        <button type="submit" name="answer" value="connect" className="button button-primary" disabled={pending}>
          {pending ? "Connecting" : "Connect"}
        </button>
        <button type="submit" name="answer" value="decline" className="button" disabled={pending} formNoValidate>
          Do not connect
        </button>
      </div>
    </form>
  );
}
