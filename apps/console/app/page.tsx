import type { AppInfo, StoreAccountStatus, TextHelperOption } from "@browsernet/contracts";
import type { Metadata } from "next";
import Link from "next/link";
import { AppChoice, AppSetup } from "@/components/app-choices.tsx";
import { Countdown } from "@/components/countdown.tsx";
import { LiveRefresh } from "@/components/live-refresh.tsx";
import { NumberToText } from "@/components/phone-row.tsx";
import { ProblemPage } from "@/components/problem.tsx";
import { PurchaseList } from "@/components/purchase-list.tsx";
import { QuoteRows } from "@/components/quote-rows.tsx";
import { Row, Sheet } from "@/components/sheet.tsx";
import { ConnectShop } from "@/components/store-account.tsx";
import { WakeSetup } from "@/components/text-helper.tsx";
import { type AgentApp, agentApps } from "@/lib/agent-apps.ts";
import { plural } from "@/lib/format.ts";
import { groupOpen, headline, inProgress, listVersion, needsWaking, splitCancelled } from "@/lib/purchases.ts";
import { agentName, FINISHED_LIMIT, loadAgents, loadInfo, loadPurchases, loadStoreAccount, loadTextHelpers, loadTexts } from "@/lib/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  const loaded = await loadPurchases();
  const groups = loaded.ok ? groupOpen(loaded.data.open) : null;
  const waiting = groups === null ? 0 : groups.waiting.length + groups.toPay.length;
  return { title: waiting > 0 ? `${waiting} waiting` : "Purchases" };
}

function HowToStart() {
  return (
    <section aria-labelledby="start-heading" className="block">
      <h2 id="start-heading">How an agent starts a purchase</h2>
      <ol className="steps">
        <li>
          <Link href="/connections">Connect your shopping agent</Link>, such as Claude Code, Codex or Cursor.
        </li>
        <li>Ask it to buy something, and tell it the most you want to spend.</li>
        <li>BrowserNet gets the exact total from the store. The purchase then shows up here, and nothing is paid until you have approved it.</li>
      </ol>
      <p className="note">An agent can ask for purchases. It can never approve one.</p>
    </section>
  );
}

/** The steps without links to other pages of BrowserNet, because this one goes on by itself. */
const stayingHere = (app: AgentApp): AgentApp => ({ ...app, steps: app.steps.map((step) => (step.link?.href.startsWith("/") ? { text: step.text } : step)) });

/** For somebody who has just signed in with their phone. After these two, everything can happen by text. */
async function FirstSteps({ hasAgent, answers, asleep, account, info }: { hasAgent: boolean; /** Whether an agent of theirs is to answer. */ answers: boolean; asleep: TextHelperOption | null; account: StoreAccountStatus | null; info: AppInfo }) {
  const texts = await loadTexts();
  const apps = agentApps(info);
  const [online, program] = [apps.filter(({ id }) => id === "claude" || id === "chatgpt").map(stayingHere), apps.find(({ id }) => id === "by-text")];
  return (
    <section aria-labelledby="start-heading" className="block">
      <h2 id="start-heading">How to start</h2>
      <ol className="steps">
        <li>
          <p className="lead">Connect your shopping agent{hasAgent && asleep === null && " - done"}</p>
          {/* The form that was sent is gone by then, so this is what answers it. */}
          <div role="status">{hasAgent && asleep === null && <p>{answers ? "It can shop for you, and answers when you text." : "It can shop for you."}</p>}</div>
          {asleep !== null && asleep.app !== null && (
            <>
              <p>
                It is connected. Last step: let your texts start it.
                {asleep.app === "claude" && " This needs a paid Claude plan. Without one, skip this. Claude then shops for you when you ask it in its app, and BrowserNet answers your texts by simple rules."}
              </p>
              <WakeSetup option={asleep} app={asleep.app} />
            </>
          )}
          {!hasAgent && asleep === null && (
            <>
              <p>It finds things, asks for them and answers your texts. It can never approve a purchase. Which AI do you use?</p>
              <div className="setups">
                {online.map((app) => (
                  <AppSetup key={app.id} app={app} />
                ))}
                {program !== undefined && <AppSetup app={program} onComputer={online.length > 0} />}
                <AppChoice name="Another one" hint="Cursor, VS Code or anything that supports MCP">
                  <p>
                    You need a computer for this. <Link href="/connections#connect">Connections</Link> shows how to connect it. It can shop for you, and answers your texts only while it waits for them.
                  </p>
                </AppChoice>
                <AppChoice name="I do not have one" hint="You need one to go on">
                  <p>BrowserNet works with your own AI, so you need an account with one. Claude can shop for you with a free account. To answer your texts, it needs a paid plan.</p>
                  <a className="button" href="https://claude.com/pricing" target="_blank" rel="noopener noreferrer">
                    See Claude’s plans
                  </a>
                </AppChoice>
              </div>
            </>
          )}
        </li>
        {account !== null && (
          <li>
            <p className="lead">Connect your Shop account{account.state === "connected" && " - done"}</p>
            {account.state !== "connected" && <ConnectShop account={account} now={Date.now()} />}
          </li>
        )}
        <li>
          <p className="lead">Go on by text</p>
          <p>
            Ask your agent for something, or text what you want to <NumberToText number={texts.ok ? (texts.data.phone?.number ?? null) : null} />. The exact price comes to your phone, and nothing is bought until you answer YES.
          </p>
        </li>
      </ol>
    </section>
  );
}

/** Without this account no store knows where to deliver, so everything that agents ask for has to wait. */
function StoreAccountNotice({ account }: { account: StoreAccountStatus | null }) {
  if (account === null || account.state === "connected") return null;
  return (
    <p className="callout notice">
      {account.state === "expired" ? "Your Shop sign-in has ended, so nothing can be bought." : "Nothing can be bought until you connect your Shop account."}{" "}
      <Link href="/connections">Go to Connections</Link>
    </p>
  );
}

export default async function PurchasesPage() {
  const [loaded, storeAccount, info, connections, helpers] = await Promise.all([loadPurchases(), loadStoreAccount(), loadInfo(), loadAgents(), loadTextHelpers()]);
  if (!loaded.ok) return <ProblemPage problem={loaded.problem} />;
  const hasAccounts = info.ok && info.data.hasAccounts;

  const account = storeAccount.ok ? storeAccount.data : null;
  const { open, finished } = loaded.data;
  const { waiting, toPay, active } = groupOpen(open);
  const asks = waiting.length + toPay.length;
  const onHold = open.filter(({ state }) => state === "on_hold").length;
  const agents = new Map(await Promise.all(waiting.map(async ({ agentId }) => [agentId, await agentName(agentId)] as const)));
  const hasAgent = connections.ok && connections.data.some(({ disconnectedAt }) => disconnectedAt === null);
  const asleep = (helpers.ok && needsWaking(helpers.data) && helpers.data.available.find(({ id }) => id === helpers.data.chosen)) || null;
  const isAsleep = asleep !== null;
  const isReady = hasAgent && !isAsleep && (account === null || account.state === "connected");
  const now = Date.now();
  const { cancelled, rest } = splitCancelled(finished, now);
  const empty = open.length === 0 && finished.length === 0;

  return (
    <>
      <LiveRefresh version={listVersion([...open, ...finished], account, connections.ok ? connections.data : [], isAsleep)} active={inProgress(open) || empty} source="/live" />
      <header className="page-head">
        <h1>
          {asks > 0
            ? `${plural(asks, "purchase")} ${asks === 1 ? "is" : "are"} waiting for you`
            : onHold > 0
              ? `${plural(onHold, "purchase")} ${onHold === 1 ? "waits" : "wait"} for your Shop account`
              : empty
                ? hasAccounts
                  ? "Welcome to BrowserNet"
                  : "No purchases yet"
                : "Nothing is waiting for you"}
        </h1>
        <p className="lede">
          {waiting.length > 0
            ? "Nothing is paid until you approve the exact total."
            : toPay.length > 0
              ? "You approved the total. Nothing is paid before you do that yourself, on the store's own page."
              : onHold > 0
                ? "There is no price before the store knows where to deliver. Nothing is bought until you approve the exact total."
                : empty && hasAccounts
                  ? isReady
                    ? "Everything is connected. From here on, it can all happen in your texts."
                    : "Your phone is connected. After these steps, everything can happen in your texts."
                  : "When an agent wants to buy something, you decide here before anything is paid."}
        </p>
      </header>

      {!(empty && hasAccounts) && <StoreAccountNotice account={account} />}

      {toPay.length > 0 && (
        <section aria-labelledby="to-pay-heading" className="block">
          <h2 id="to-pay-heading">Ready for you to pay</h2>
          <PurchaseList purchases={toPay} />
        </section>
      )}
      {waiting.map((purchase) => (
        <article key={purchase.id} className="block" aria-labelledby={`waiting-${purchase.id}`}>
          <h2 id={`waiting-${purchase.id}`}>{headline(purchase)}</h2>
          <Sheet tone="asks">
            <QuoteRows purchase={purchase} agent={agents.get(purchase.agentId) ?? purchase.agentId} />
            <Row label="Your decision">
              {purchase.quote && <Countdown expiresAt={purchase.quote.expiresAt} now={now} />}
              <Link className="button button-primary" href={`/purchases/${purchase.id}`} aria-describedby={`waiting-${purchase.id}`}>
                Review and decide
              </Link>
            </Row>
          </Sheet>
        </article>
      ))}

      {cancelled.length > 0 && (
        <section aria-labelledby="cancelled-heading" className="block">
          <h2 id="cancelled-heading">Cancelled by the merchant this week</h2>
          <PurchaseList purchases={cancelled} />
        </section>
      )}
      {active.length > 0 && (
        <section aria-labelledby="active-heading" className="block">
          <h2 id="active-heading">Active</h2>
          <PurchaseList purchases={active} />
        </section>
      )}
      {rest.length > 0 && (
        <section aria-labelledby="finished-heading" className="block">
          <h2 id="finished-heading">Finished</h2>
          <PurchaseList purchases={rest} />
          {finished.length === FINISHED_LIMIT && <p className="note">Only the latest {FINISHED_LIMIT} are listed.</p>}
        </section>
      )}
      {empty && (info.ok && info.data.hasAccounts ? <FirstSteps hasAgent={hasAgent} answers={helpers.ok && helpers.data.chosen !== null} asleep={asleep} account={account} info={info.data} /> : <HowToStart />)}
    </>
  );
}
