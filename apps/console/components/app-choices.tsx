import type { ReactNode } from "react";
import type { AgentApp } from "../lib/agent-apps.ts";
import { KeyMaker } from "./key-maker.tsx";
import { OneOpen } from "./one-open.tsx";
import { Steps } from "./steps.tsx";

export function AppChoice({ name, hint, onComputer = false, children }: { name: string; hint: string; /** Left out where there is no terminal. */ onComputer?: boolean; children: ReactNode }) {
  return (
    <OneOpen name="agent-app" {...(onComputer && { className: "only-mouse" })}>
      <summary>
        <span className="setup-name">
          <span className="lead">{name}</span> <span className="note">{hint}</span>
        </span>
      </summary>
      {children}
    </OneOpen>
  );
}

/** One app that an agent can be connected from, with its steps. */
export function AppSetup({ app: { name, hint, steps, note, key }, onComputer = false }: { app: AgentApp; onComputer?: boolean }) {
  return (
    <AppChoice name={name} hint={hint} onComputer={onComputer}>
      {note !== undefined && <p className="note">{note}</p>}
      <Steps steps={steps} of={name} />
      {key !== undefined && <KeyMaker kind={key} appName={key === "desktop" ? name : "My agent"} />}
    </AppChoice>
  );
}
