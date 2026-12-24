import type { PhoneSignIn } from "@browsernet/contracts";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AskByText, FirstText } from "@/components/first-text.tsx";
import { LiveRefresh } from "@/components/live-refresh.tsx";
import { EnterCode, NewCode } from "@/components/phone-sign-in.tsx";
import { ProblemPage } from "@/components/problem.tsx";
import { signInVersion } from "@/lib/purchases.ts";
import { loadInfo, loadSignIn } from "@/lib/server.ts";
import { pageAfter, SIGN_IN_PATH, signInAddress } from "@/lib/session.ts";

const TITLES = { text_first: "Text BrowserNet first", not_imessage: "That came as an SMS", code_sent: "Enter your code", ask_by_text: "Ask for your code by text", trouble: "Your code did not get through" } as const;

export async function generateMetadata(): Promise<Metadata> {
  const signIn = await loadSignIn();
  return { title: signIn.ok && signIn.data !== null ? TITLES[signIn.data.state] : "Sign in" };
}

function lede({ state, isNew, phone, problem }: PhoneSignIn): string {
  switch (state) {
    case "text_first":
      return "It answers with your code, which also shows that the phone is yours.";
    case "not_imessage":
      return "Anybody can fake the sender of an SMS, so BrowserNet only takes iMessage. Turn it on in Settings > Apps > Messages, then send the text again.";
    case "code_sent":
      return isNew ? `BrowserNet has texted it to ${phone}.` : `BrowserNet texts it to ${phone}, if that one has an account.`;
    case "ask_by_text":
      return `A lot of codes were sent to ${phone} already. To get another one, ask for it from that phone.`;
    case "trouble":
      return problem ?? "Try again in a few minutes.";
  }
}

export default async function CodePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const [info, signIn, { next, invitation }] = await Promise.all([loadInfo(), loadSignIn(), searchParams]);
  if (info.ok) redirect(pageAfter(next));
  if (info.problem.kind !== "signed_out") return <ProblemPage problem={info.problem} />;
  if (!signIn.ok) return <ProblemPage problem={signIn.problem} />;
  const startAgain = signInAddress(SIGN_IN_PATH, next, invitation);
  if (signIn.data === null) redirect(`${startAgain}${startAgain.includes("?") ? "&" : "?"}over`);

  const { state, isNew, phone, toText, request, resendAt } = signIn.data;
  return (
    <>
      <LiveRefresh version={signInVersion(signIn.data)} active source="/sign-in/live" />
      <header className="page-head">
        <h1>{TITLES[state]}</h1>
        <p className="lede">{lede(signIn.data)}</p>
      </header>
      {toText === null ? (
        <>
          <EnterCode next={pageAfter(next)} />
          <NewCode resendAt={resendAt} now={Date.now()} />
          {request !== null && (
            <details className="more">
              <summary>No code comes?</summary>
              <p>
                Only a phone that has an account gets one. Check the number, or <Link href={startAgain}>start again with your invitation</Link> if you are new here.
              </p>
              <p>If yours has an account, text “{request}” in your conversation with BrowserNet. Your code comes back there.</p>
            </details>
          )}
        </>
      ) : (
        <>
          {toText.number === null ? <AskByText text={toText.text} phone={phone} /> : <FirstText number={toText.number} text={toText.text} phone={phone} isNew={isNew} />}
          <details className="more">
            <summary>Nothing comes back?</summary>
            <p>BrowserNet waits for a text from {phone}. If that is not yours, use another number.</p>
            <p>If it is, your iPhone may be sending from your email address. Open Settings, then Apps, Messages, and Send &amp; Receive. Under “Start new conversations from”, choose your phone number, and text again.</p>
          </details>
        </>
      )}
      <p className="after-form">
        <Link href={startAgain}>Use another number</Link>
      </p>
    </>
  );
}
