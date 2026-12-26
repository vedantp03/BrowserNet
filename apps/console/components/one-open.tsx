"use client";

import type { ReactNode, SyntheticEvent } from "react";

/** The one above closes when this opens, which moves its title out of sight. */
const showTitle = ({ currentTarget: details }: SyntheticEvent<HTMLDetailsElement>): void => {
  if (details.open && details.getBoundingClientRect().top < 0) details.scrollIntoView({ block: "start" });
};

/** Only one of those with the same name is open at a time. */
export function OneOpen({ name, className, children }: { name: string; className?: string; children: ReactNode }) {
  return (
    <details name={name} onToggle={showTitle} {...(className !== undefined && { className })}>
      {children}
    </details>
  );
}
