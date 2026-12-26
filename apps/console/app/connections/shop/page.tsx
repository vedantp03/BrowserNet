import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { LiveRefresh } from "@/components/live-refresh.tsx";
import { NumberToText } from "@/components/phone-row.tsx";
import { ProblemPage } from "@/components/problem.tsx";
import { ConnectShop, StoreAccountSheet } from "@/components/store-account.tsx";
import { connectionsVersion } from "@/lib/purchases.ts";
import { loadStoreAccount, loadTexts } from "@/lib/server.ts";

export const metadata: Metadata = { title: "Your Shop account" };

/** Where the link in the owner's texts leads, and where they come back to from Shop. So it is about nothing else. */
export default async function ShopPage() {
  const [account, texts] = await Promise.all([loadStoreAccount(), loadTexts()]);
  if (!account.ok) return <ProblemPage problem={account.problem} />;
  if (account.data === null) notFound();
  const { data } = account;
  const hasNoAddress = data.state === "connected" && data.deliverTo === null && data.problem === null;
  const number = texts.ok && texts.data.phone?.state !== "waiting" ? (texts.data.phone?.number ?? null) : null;
  return (
    <>
      <LiveRefresh version={connectionsVersion([], data)} active source="/live?shop" />
      {data.state === "connected" ? (
        <>
          <header className="page-head">
            <h1>Shop is connected</h1>
            <p className="lede">
              {hasNoAddress ? (
                <>One thing is missing: a delivery address. Add one in Shop{number === null ? "." : ", and then text DONE."}</>
              ) : number === null ? (
                <>
                  What waited for it goes on by itself. <Link href="/">Go to your purchases</Link>
                </>
              ) : (
                <>
                  Go back to your texts with <NumberToText number={number} />. Everything else happens there.
                </>
              )}
            </p>
          </header>
          <StoreAccountSheet account={data} now={Date.now()} />
        </>
      ) : (
        <>
          <header className="page-head">
            <h1>{data.state === "expired" ? "Connect Shop again" : "Connect Shop"}</h1>
          </header>
          <div className="block one-thing">
            <ConnectShop account={data} now={Date.now()} />
          </div>
        </>
      )}
    </>
  );
}
