"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

interface Props {
  /** Fingerprint of what this page shows. */
  version: string;
  /** True while something is about to change. Any page can change at any time, such as when somebody signs out everywhere else. */
  active: boolean;
  source: string;
}

const INTERVAL_MS = 2_000;
const MAX_INTERVAL_MS = 15_000;

/** Asks the console server for a fingerprint, and re-renders the page only when that has changed. */
export function LiveRefresh({ version, active, source }: Props) {
  const router = useRouter();
  const [lost, setLost] = useState(false);
  const refreshedFor = useRef(version);

  // On a page that was opened from a link, Next brings in what a server action changed, but not the tab's title.
  useEffect(() => {
    if (refreshedFor.current === version) return;
    refreshedFor.current = version;
    router.refresh();
  }, [router, version]);

  useEffect(() => {
    const interval = active ? INTERVAL_MS : MAX_INTERVAL_MS;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let misses = 0;

    const check = async () => {
      if (document.visibilityState === "visible") {
        try {
          const response = await fetch(source, { cache: "no-store", signal: stop.signal });
          // They signed out in another window. A page that loads as a whole leads to the sign-in.
          if (response.status === 401) return window.location.reload();
          if (!response.ok) throw new Error(`status ${response.status}`);
          const latest = await response.text();
          if (stop.signal.aborted) return;
          misses = 0;
          setLost(false);
          if (latest !== version) {
            refreshedFor.current = latest;
            router.refresh();
          }
        } catch {
          if (stop.signal.aborted) return;
          misses += 1;
          // One missed answer is common while the API restarts.
          if (misses >= 2) setLost(true);
        }
      }
      timer = setTimeout(check, Math.min(interval * 2 ** misses, MAX_INTERVAL_MS));
    };
    timer = setTimeout(check, interval);

    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      clearTimeout(timer);
      void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stop.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, router, source, version]);

  return (
    <div role="status" className="live">
      {active && lost && <p className="callout">BrowserNet is not answering, so this page may be out of date. It keeps trying.</p>}
    </div>
  );
}
