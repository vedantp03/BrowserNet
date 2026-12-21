import type { ReactNode } from "react";

export function Sheet({ children, tone }: { children: ReactNode; tone?: "inverse" | "asks" }) {
  return <dl className={tone ? `sheet sheet-${tone}` : "sheet"}>{children}</dl>;
}

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}
