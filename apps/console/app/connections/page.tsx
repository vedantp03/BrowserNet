import { type AgentConnection, BY_TEXT, type TextHelpers } from "@browsernet/contracts";
import type { Metadata } from "next";
import { ActionButton } from "@/components/action-button.tsx";
import { KeyMaker } from "@/components/key-maker.tsx";
import { LiveRefresh } from "@/components/live-refresh.tsx";
import { ProblemPage } from "@/components/problem.tsx";
import { Steps } from "@/components/steps.tsx";
import { StoreAccountSheet } from "@/components/store-account.tsx";
import { agentApps, isOnInternet } from "@/lib/agent-apps.ts";
import { connectionsVersion } from "@/lib/purchases.ts";
import { loadAgents, loadInfo, loadStoreAccount, loadTextHelpers } from "@/lib/server.ts";
import { signInPlaces } from "@/lib/sign-ins.ts";
import { plainText } from "@/lib/text.ts";
import { localTimes } from "@/lib/times.ts";
import { removeAgent } from "./actions.ts";

export const metadata: Metadata = { title: "Connections" };

const listOf = (items: string[]) => new Intl.ListFormat("en-US").format(items);

/** The agent that answers the owner's texts. One that BrowserNet starts by itself is only known by its name here. */
function answeringAgent({ chosen, available }: TextHelpers, agents: AgentConnection[]): string | null {
  const program = available.find(({ id, kind }) => id === chosen && kind === "program");
  return program === undefined ? chosen : (agents.find(({ name }) => name === `${program.name}${BY_TEXT}`)?.id ?? null);
}

async function AgentList({ agents, answering = null }: { agents: AgentConnection[]; answering?: string | null }) {
  const { dayTime } = await localTimes();
  return (
    <ul className="ledger ledger-plain">
      {agents.map((agent) => {
        const { id, name, via, connectedAt, lastUsedAt, disconnectedAt } = agent;
        const shown = plainText(name, 60);
        const places = signInPlaces(agent);
        return (
          <li key={id}>
            <div className="ledger-what">
              <p className="lead">
                <bdi>{shown}</bdi>
              </p>
              <p className="note">
                {disconnectedAt === null
                  ? `Connected on ${dayTime(connectedAt)}. ${lastUsedAt === null ? "Not used yet" : `Last used on ${dayTime(lastUsedAt)}`}.`
                  : `Disconnected on ${dayTime(disconnectedAt)}.`}
              </p>
              {(via === "key" || places.length > 0) && <p className="note">{via === "key" ? "Uses a key." : `Signed in from ${listOf(places)}.`}</p>}
            </div>
            {disconnectedAt === null && (
              <ActionButton action={removeAgent} busy="Disconnecting" fields={{ agentId: id }} label={`Disconnect ${shown}`} confirm={`Disconnect ${shown}? It has to ask you again before it can use BrowserNet.${id === answering ? " BrowserNet then answers your texts by simple rules." : ""}`}>
                Disconnect
              </ActionButton>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export default async function ConnectionsPage() {
  const [info, agents, account, helpers] = await Promise.all([loadInfo(), loadAgents(), loadStoreAccount(), loadTextHelpers()]);
  if (!info.ok) return <ProblemPage problem={info.problem} />;
  if (!agents.ok) return <ProblemPage problem={agents.problem} />;
  if (!account.ok) return <ProblemPage problem={account.problem} />;

  const connected = agents.data.filter(({ disconnectedAt }) => disconnectedAt === null);
  const past = agents.data.filter(({ disconnectedAt }) => disconnectedAt !== null);
  return (
    <>
      {/* Both an agent that signs in and the owner's own sign-in at Shop finish in another window. */}
      <LiveRefresh version={connectionsVersion(agents.data, account.data)} active source="/live?connections" />
      <header className="page-head">
        <h1>Connections</h1>
        <p className="lede">{account.data === null ? "Your agents ask for purchases here. Only you can approve them." : "Your Shop account says where things go. Your agents ask for purchases. Only you can approve them."}</p>
      </header>

      {account.data !== null && (
        <section className="block" id="shop" aria-labelledby="shop-heading">
          <h2 id="shop-heading">Your Shop account</h2>
          <StoreAccountSheet account={account.data} now={Date.now()} />
        </section>
      )}

      <section className="block" aria-labelledby="agents-heading">
        <h2 id="agents-heading">Your agents</h2>
        {connected.length > 0 ? <AgentList agents={connected} answering={helpers.ok ? answeringAgent(helpers.data, connected) : null} /> : <p>No agent is connected yet. Choose your app below.</p>}
        {past.length > 0 && (
          <details className="past">
            <summary>Disconnected agents</summary>
            <AgentList agents={past} />
          </details>
        )}
      </section>

      <section className="block" id="connect" aria-labelledby="connect-heading">
        <h2 id="connect-heading">Connect an agent</h2>
        <div className="setups">
          {agentApps(info.data).map(({ id, name, hint, steps, note, key }) => (
            // Only one is open at a time, because they share a name.
            <details key={id} name="agent-app">
              <summary>
                <span className="setup-name">
                  <span className="lead">{name}</span> <span className="note">{hint}</span>
                </span>
              </summary>
              {note !== undefined && <p className="note">{note}</p>}
              <Steps steps={steps} of={name} />
              {key !== undefined && <KeyMaker kind={key} appName={key === "desktop" ? name : "My agent"} />}
            </details>
          ))}
        </div>
        {!isOnInternet(info.data.mcpUrl) && <p className="note">Apps that run on somebody else’s servers, such as ChatGPT or claude.ai in a browser, cannot reach this BrowserNet, because it is not on the internet.</p>}
      </section>
    </>
  );
}
