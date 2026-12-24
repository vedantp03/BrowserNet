"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export function NavLink({ href, children }: { href: "/" | "/texts" | "/connections" | "/metrics" | "/account"; children: string }) {
  const path = usePathname();
  const current = href === "/" ? path === "/" || path.startsWith("/purchases/") : path === href;
  return (
    <Link href={href} aria-current={path === href ? "page" : current ? "true" : undefined}>
      {children}
    </Link>
  );
}
