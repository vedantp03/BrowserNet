import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AskForCode } from "@/components/phone-sign-in.tsx";
import { ProblemPage } from "@/components/problem.tsx";
import { SIGN_IN_OVER } from "@/lib/phone-sign-in.ts";
import { loadInfo } from "@/lib/server.ts";
import { invitationIn, pageAfter, SIGN_IN_PATH, signInAddress } from "@/lib/session.ts";

export const metadata: Metadata = { title: "Sign in" };

type Query = Promise<Record<string, string | string[] | undefined>>;

export default async function SignInPage({ searchParams }: { searchParams: Query }) {
  const [info, { next, invitation, deleted, over }] = await Promise.all([loadInfo(), searchParams]);
  if (info.ok) redirect(pageAfter(next));
  if (info.problem.kind !== "signed_out") return <ProblemPage problem={info.problem} />;
  const invited = invitationIn(invitation);
  return (
    <>
      <header className="page-head">
        <h1>{invited === "" ? "Sign in with your phone" : "You are invited to BrowserNet"}</h1>
        <p className="lede">{invited === "" ? "BrowserNet texts you a code. There is no password." : "Your shopping agent finds things and asks. You say YES or NO by text, and nothing is bought without it."}</p>
      </header>
      {deleted !== undefined && <p className="callout notice">Your account is deleted, with everything in it.</p>}
      {over !== undefined && <p className="callout notice">{SIGN_IN_OVER}</p>}
      <AskForCode next={pageAfter(next)} invitation={invited} />
      {invited !== "" && (
        <p className="after-form">
          Already have an account? <Link href={signInAddress(SIGN_IN_PATH, next)}>Sign in without the invitation</Link>
        </p>
      )}
      <p className="note after-form">A service called Photon carries the texts. It can read them, including your address and payment links.</p>
    </>
  );
}
