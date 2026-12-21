"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

interface Props {
  /** Fingerprint of what this page shows. */
  version: string;
  /** False once everything on the page has settled. Polling stops then. */
  active: boolean;
  source: string;
}

const INTERVAL_MS = 2_000;
const MAX_INTERVAL_MS = 15_000;

/** Asks the console server for a fingerprint, and re-renders the page only when that has changed. */
export function LiveRefresh({ version, active, source }: Props) {
  const router = useRouter();
  const [lost, setLost] = useState(false);

  useEffect(() => {
    if (!active) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let misses = 0;

    const check = async () => {
      if (document.visibilityState === "visible") {
        try {
          const response = await fetch(source, { cache: "no-store", signal: stop.signal });
          if (!response.ok) throw new Error(`status ${response.status}`);
          const latest = await response.text();
          if (stop.signal.aborted) return;
          misses = 0;
          setLost(false);
          if (latest !== version) router.refresh();
        } catch {
          if (stop.signal.aborted) return;
          misses += 1;
          // One missed answer is common while the API restarts.
          if (misses >= 2) setLost(true);
        }
      }
      timer = setTimeout(check, Math.min(INTERVAL_MS * 2 ** misses, MAX_INTERVAL_MS));
    };
    timer = setTimeout(check, INTERVAL_MS);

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
