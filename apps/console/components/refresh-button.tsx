"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";

export function RefreshButton({ primary = false, children = "Refresh" }: { primary?: boolean; children?: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <button type="button" className={primary ? "button button-primary" : "button"} disabled={pending} onClick={() => start(() => router.refresh())}>
      {pending ? "Checking" : children}
    </button>
  );
}
