import type { Metadata, Viewport } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { NavLink } from "@/components/nav-link.tsx";
import { TimeZone } from "@/components/time-zone.tsx";
import { loadInfo } from "@/lib/server.ts";
import { ownZone } from "@/lib/times.ts";
import "./globals.css";

export const metadata: Metadata = { title: { default: "BrowserNet", template: "%s · BrowserNet" } };
export const viewport: Viewport = {
  colorScheme: "light dark",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#eceeec" },
    { media: "(prefers-color-scheme: dark)", color: "#0f1412" },
  ],
};

/** Every page is live data behind a per-request script nonce, so nothing may be prerendered. */
export const dynamic = "force-dynamic";

const MODE_COPY = {
  sandbox: { short: "Practice", more: ": no real money moves" },
  play: { short: "Play money", more: ": real stores, but nothing is really bought" },
  live: { short: "Real stores", more: ": you pay at the store" },
} as const;

export default async function RootLayout({ children }: { children: ReactNode }) {
  const [info, zone] = await Promise.all([loadInfo(), ownZone()]);
  const mode = info.ok ? MODE_COPY[info.data.mode] : null;
  const isSignedOut = !info.ok && info.problem.kind === "signed_out";
  return (
    <html lang="en">
      <body>
        <TimeZone shown={zone.name} />
        <a className="skip" href="#content">
          Skip to content
        </a>
        <header className="bar">
          <div className="bar-inner">
            <Link href="/" className="wordmark">
              BrowserNet
            </Link>
            {!isSignedOut && (
              <nav aria-label="Main">
                <NavLink href="/">Purchases</NavLink>
                <NavLink href="/texts">Texts</NavLink>
                <NavLink href="/connections">Connections</NavLink>
                {info.ok && info.data.hasAccounts ? <NavLink href="/account">Account</NavLink> : <NavLink href="/metrics">Metrics</NavLink>}
              </nav>
            )}
            {mode && (
              <p className="mode">
                {mode.short}
                <span className="mode-more">{mode.more}</span>
              </p>
            )}
          </div>
        </header>
        <main id="content" tabIndex={-1}>
          {children}
        </main>
      </body>
    </html>
  );
}
