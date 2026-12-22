import type { PhoneStatus } from "@browsernet/contracts";
import { disconnectThePhone } from "../app/texts/actions.ts";
import { ActionButton } from "./action-button.tsx";
import { PhoneForm } from "./phone-form.tsx";
import { Row } from "./sheet.tsx";

const HEADLINES: Record<PhoneStatus["state"], (owner: string) => string> = {
  connecting: () => "Connecting to Photon.",
  waiting: () => "Almost done. Text “hi” to your Photon number.",
  connected: (owner) => `Connected to ${owner}.`,
  trouble: () => "Your phone is not getting through.",
};

const DETAILS: Record<PhoneStatus["state"], (owner: string) => string> = {
  connecting: (owner) => `BrowserNet answers texts from ${owner}.`,
  waiting: (owner) => `Send it from ${owner}. The number to text is in your Photon project, under iMessage.`,
  connected: () => "Everything BrowserNet says here also goes to your phone. It answers nobody else.",
  trouble: () => "BrowserNet keeps trying, and nothing you texted is lost in the meantime. To change the key or the number, disconnect first.",
};

function Elsewhere({ to, children }: { to: string; children: string }) {
  return (
    <a href={`https://app.beta.photon.codes${to}`} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

/** The owner's real phone, in place of this page. */
export function PhoneRow({ phone }: { phone: PhoneStatus | null }) {
  if (phone !== null) {
    return (
      <Row label="Your phone">
        <p className="lead">{HEADLINES[phone.state](phone.owner)}</p>
        {phone.problem !== null && <p className="callout">{phone.problem}</p>}
        <p>{DETAILS[phone.state](phone.owner)}</p>
        <ActionButton action={disconnectThePhone} busy="Disconnecting" label="Disconnect your phone" confirm="Disconnect your phone? BrowserNet forgets the key and your number, and stops texting you.">
          Disconnect
        </ActionButton>
      </Row>
    );
  }
  return (
    <Row label="Your phone">
      <p className="lead">Text from Apple’s Messages app instead of this page.</p>
      <p>A service called Photon carries the texts. It can read them, including your address and payment links.</p>
      <ol className="steps">
        <li>
          Sign up at <Elsewhere to="">Photon</Elsewhere> and make a project with <strong>Start from scratch</strong>.
        </li>
        <li>
          Open <Elsewhere to="/project/platforms/imessage">iMessage</Elsewhere>, choose <strong>Shared line</strong> and add the number you text from. Photon shows you the number to text.
        </li>
        <li>
          Open <Elsewhere to="/project/api-keys">API keys</Elsewhere>. The project ID is under the title. Make a key with <strong>Custom</strong>, <strong>project:read</strong> and <strong>project:write</strong>.
        </li>
      </ol>
      <PhoneForm />
    </Row>
  );
}
