import Markdown, { type Components } from "react-markdown";
import { ExternalLink } from "./external-link.tsx";

const asLead: Components["h1"] = ({ children }) => <p className="lead">{children}</p>;

/** Links go through the console's own rules, and a heading of the store must not look like one of the console's. */
const COMPONENTS: Components = {
  a: ({ href, children }) => <ExternalLink url={href}>{typeof children === "string" ? children : "Open the link"}</ExternalLink>,
  h1: asLead,
  h2: asLead,
  h3: asLead,
  h4: asLead,
  h5: asLead,
  h6: asLead,
};

/** Text that the store wants its buyers to see, in full. Raw HTML in it stays text, and pictures are left out. */
export function MerchantMarkdown({ children }: { children: string }) {
  return (
    <div className="merchant-text">
      <Markdown components={COMPONENTS} disallowedElements={["img"]}>
        {children}
      </Markdown>
    </div>
  );
}
