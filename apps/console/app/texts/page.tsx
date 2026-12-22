import type { Metadata } from "next";
import Link from "next/link";
import { ComposeText } from "@/components/compose-text.tsx";
import { LiveRefresh } from "@/components/live-refresh.tsx";
import { ProblemPage } from "@/components/problem.tsx";
import { TextThread } from "@/components/text-thread.tsx";
import { textsVersion } from "@/lib/purchases.ts";
import { loadStoreAccount, loadTexts } from "@/lib/server.ts";

export const metadata: Metadata = { title: "Texts" };

export default async function TextsPage() {
  const [texts, account] = await Promise.all([loadTexts(), loadStoreAccount()]);
  if (!texts.ok) return <ProblemPage problem={texts.problem} />;
  const needsShop = account.ok && account.data !== null && account.data.state !== "connected";
  return (
    <>
      <LiveRefresh version={textsVersion(texts.data)} active watching source="/live?texts" />
      <header className="page-head">
        <h1>Texts</h1>
        <p className="lede">Text what you want. BrowserNet answers with one item and its full price. Nothing is bought without your YES.</p>
      </header>
      {needsShop && (
        <p className="callout notice">
          Connect your Shop account first, so that stores know where to deliver. <Link href="/connections">Go to Connections</Link>
        </p>
      )}
      <TextThread conversation={texts.data} />
      <ComposeText />
      <p className="note">This page stands in for your phone. No real text messages are sent yet.</p>
    </>
  );
}
