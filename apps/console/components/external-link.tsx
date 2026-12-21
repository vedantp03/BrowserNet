import { safeLink } from "../lib/text.ts";

interface Props {
  url: string | null | undefined;
  children: string;
  button?: "plain" | "primary";
}

/** The only way this console links to another site: web addresses only, with the real host in view. */
export function ExternalLink({ url, children, button }: Props) {
  if (!url) return null;
  const link = safeLink(url);
  if (link === null) return <p className="note">A link came with this purchase, but it is not a web address, so it is not shown.</p>;
  return (
    <a
      className={button ? `button external${button === "primary" ? " button-primary" : ""}` : "external"}
      href={link.href}
      target="_blank"
      rel="noopener noreferrer"
    >
      <span>{children}</span> <span className="external-host">{link.host}</span>
    </a>
  );
}
