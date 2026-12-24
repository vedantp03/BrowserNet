import type { Metadata } from "next";
import Link from "next/link";
import { ComposeText } from "@/components/compose-text.tsx";
import { LiveRefresh } from "@/components/live-refresh.tsx";
import { PhoneRow } from "@/components/phone-row.tsx";
import { ProblemPage } from "@/components/problem.tsx";
import { Sheet } from "@/components/sheet.tsx";
import { TextHelperRow } from "@/components/text-helper.tsx";
import { TextThread } from "@/components/text-thread.tsx";
import { answerCommand } from "@/lib/agent-apps.ts";
import { textsVersion } from "@/lib/purchases.ts";
import { loadInfo, loadStoreAccount, loadTextHelpers, loadTexts } from "@/lib/server.ts";

export const metadata: Metadata = { title: "Texts" };

export default async function TextsPage() {
  const [texts, info, account, helpers] = await Promise.all([loadTexts(), loadInfo(), loadStoreAccount(), loadTextHelpers()]);
  if (!texts.ok) return <ProblemPage problem={texts.problem} />;
  if (!info.ok) return <ProblemPage problem={info.problem} />;
  if (!helpers.ok) return <ProblemPage problem={helpers.problem} />;
  const { canTextPhones, hasAccounts, mcpUrl } = info.data;
  const { phone } = texts.data;
  const isOnPhone = phone !== null && phone.state !== "waiting";
  const needsShop = account.ok && account.data !== null && account.data.state !== "connected";
  return (
    <>
      <LiveRefresh version={textsVersion(texts.data, account.ok ? account.data : null, helpers.data)} active source="/live?texts" />
      <header className="page-head">
        <h1>Texts</h1>
        {texts.data.messages.length === 0 && <p className="lede">Text what you want. BrowserNet answers with one item and its full price. Nothing is bought without your YES.</p>}
      </header>
      {needsShop && (
        <p className="callout notice">
          Your Shop account is not connected. Text LINK and you get a link for it here, or do it now. <Link href="/connections">Go to Connections</Link>
        </p>
      )}
      <TextThread conversation={texts.data} />
      <ComposeText seen={texts.data.messages.at(-1)?.id ?? null} />
      <p className="note">{!isOnPhone ? `This page stands in for your phone${canTextPhones ? " until you connect it below" : ""}.` : "The same conversation is on your phone. You can write in either place."}</p>
      <Sheet>
        <PhoneRow phone={phone} canConnect={canTextPhones} isAccount={hasAccounts} />
        <TextHelperRow helpers={helpers.data} command={hasAccounts ? answerCommand(mcpUrl) : null} />
      </Sheet>
    </>
  );
}
