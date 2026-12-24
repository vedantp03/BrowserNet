import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton } from "@/components/action-button.tsx";
import { LiveRefresh } from "@/components/live-refresh.tsx";
import { ProblemPage } from "@/components/problem.tsx";
import { Row, Sheet } from "@/components/sheet.tsx";
import { UNDER_WAY_FIELD } from "@/lib/account.ts";
import { plural } from "@/lib/format.ts";
import { accountVersion } from "@/lib/purchases.ts";
import { loadAccount, loadInfo } from "@/lib/server.ts";
import { plainText } from "@/lib/text.ts";
import { localTimes } from "@/lib/times.ts";
import { deleteEverything, signOutHere, signOutTheOthers } from "./actions.ts";

export const metadata: Metadata = { title: "Account" };

export default async function AccountPage() {
  const info = await loadInfo();
  if (!info.ok) return <ProblemPage problem={info.problem} />;
  if (!info.data.hasAccounts) notFound();
  const account = await loadAccount();
  if (!account.ok) return <ProblemPage problem={account.problem} />;

  const { phone, createdAt, sessions, underWay } = account.data;
  const { day, dayTime } = await localTimes();
  const warning = underWay === 0 ? "" : underWay === null ? " BrowserNet cannot see right now whether purchases are under way. It stops following them." : ` ${plural(underWay, "purchase")} that you approved ${underWay === 1 ? "is" : "are"} still under way, and BrowserNet stops following ${underWay === 1 ? "it" : "them"}.`;
  return (
    <>
      <LiveRefresh version={accountVersion(account.data)} active={false} source="/live?account" />
      <header className="page-head">
        <h1>Your account</h1>
        <p className="lede">Your agents, your Shop account and your orders belong to this phone. Nobody else sees them.</p>
      </header>
      <Sheet>
        <Row label="Your phone">
          <p className="lead">You sign in with {phone}.</p>
          <p className="note">Your account is from {day(createdAt)}. A YES from this phone approves a purchase, so if you ever give the number up, delete your account first.</p>
        </Row>
        <Row label="Signed in">
          <ul className="sessions">
            {sessions.map(({ browser, signedInAt, lastUsedAt, isThis }) => (
              <li key={`${signedInAt} ${lastUsedAt}`}>
                <p className="lead">
                  <bdi>{browser === null ? "A browser" : plainText(browser, 60)}</bdi>
                  {isThis && " (this one)"}
                </p>
                <p className="note">
                  Since {dayTime(signedInAt)}
                  {!isThis && `, last used on ${dayTime(lastUsedAt)}`}
                </p>
              </li>
            ))}
          </ul>
          <div className="actions">
            <ActionButton action={signOutHere} busy="Signing out">
              Sign out
            </ActionButton>
            {sessions.length > 1 && (
              <ActionButton action={signOutTheOthers} busy="Signing out">
                Sign out everywhere else
              </ActionButton>
            )}
          </div>
        </Row>
        <Row label="Metrics">
          <p>
            <Link href="/metrics">See how your purchases went</Link>
          </p>
        </Row>
        <Row label="Delete">
          <p>Deletes your purchases, your texts, your agents’ access and the connection to your Shop account. Orders that a store already has are not cancelled. Your Messages app keeps the texts, and Photon, which carries them, may keep copies.</p>
          {warning !== "" && <p className="callout">{warning.trim()}</p>}
          <ActionButton action={deleteEverything} busy="Deleting" fields={{ [UNDER_WAY_FIELD]: String(underWay) }} confirm={`Delete your account and everything in it? This cannot be undone.${warning}`}>
            Delete my account
          </ActionButton>
        </Row>
      </Sheet>
    </>
  );
}
