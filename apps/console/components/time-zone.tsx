"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { ZONE_COOKIE } from "../lib/format.ts";

const YEAR_S = 365 * 24 * 60 * 60;

/** Tells the server which time zone this browser is in, and gets the page again when its times were in another one. */
export function TimeZone({ shown }: { shown: string }) {
  const router = useRouter();
  useEffect(() => {
    const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (own === shown) return;
    document.cookie = `${ZONE_COOKIE}=${encodeURIComponent(own)}; path=/; max-age=${YEAR_S}; samesite=lax${window.location.protocol === "https:" ? "; secure" : ""}`;
    router.refresh();
  }, [router, shown]);
  return null;
}
