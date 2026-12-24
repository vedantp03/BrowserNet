import type { PhoneStatus } from "@browsernet/contracts";
import type { ReactNode } from "react";
import { disconnectThePhone } from "../app/texts/actions.ts";
import { formatPhone } from "../lib/format.ts";
import { ActionButton } from "./action-button.tsx";
import { PhoneForm } from "./phone-form.tsx";
import { Row } from "./sheet.tsx";

/** The number to text. On a phone or a Mac, it opens Messages. */
export function NumberToText({ number }: { number: string | null }) {
  if (number === null) return "your BrowserNet number";
  const shown = formatPhone(number);
  return /^\+\d+$/.test(number) ? (
    <a href={`sms:${number}`} className="nowrap">
      {shown}
    </a>
  ) : (
    shown
  );
}

function headline({ state, owner, number }: PhoneStatus): ReactNode {
  switch (state) {
    case "connecting":
      return "Connecting to your phone.";
    case "waiting":
      return (
        <>
          Almost done. Text “hi” to <NumberToText number={number} />.
        </>
      );
    case "connected":
      return `Connected to ${owner}.`;
    case "trouble":
      return "Your phone is not getting through.";
  }
}

function details({ state, owner, number }: PhoneStatus, isAccount: boolean): ReactNode {
  switch (state) {
    case "connecting":
      return `BrowserNet answers texts from ${owner}.`;
    case "waiting":
      return `Send it from ${owner}, in Apple’s Messages app. Everything after that happens there.`;
    case "connected":
      return (
        <>
          Text <NumberToText number={number} /> whenever you want something.{isAccount ? "" : " BrowserNet answers nobody else."}
        </>
      );
    case "trouble":
      return `BrowserNet keeps trying, and nothing you texted is lost in the meantime.${isAccount ? "" : " To change your number, disconnect first."}`;
  }
}

/** The owner's real phone, in place of this page. It cannot be taken off where they sign in with it. */
export function PhoneRow({ phone, canConnect, isAccount }: { phone: PhoneStatus | null; canConnect: boolean; isAccount: boolean }) {
  if (phone !== null) {
    return (
      <Row label="Your phone">
        <p className="lead">{headline(phone)}</p>
        {phone.problem !== null && <p className="callout">{phone.problem}</p>}
        <p>{details(phone, isAccount)}</p>
        {!isAccount && (
          <ActionButton action={disconnectThePhone} busy="Disconnecting" label="Disconnect your phone" confirm="Disconnect your phone? BrowserNet forgets your number and stops texting you.">
            Disconnect
          </ActionButton>
        )}
      </Row>
    );
  }
  if (!canConnect) {
    return (
      <Row label="Your phone">
        <p className="lead">This BrowserNet cannot text phones yet.</p>
        <p>Whoever runs it has to add a Photon project once, for everybody: PHOTON_PROJECT_ID and PHOTON_API_KEY in its .env file. The README has the steps.</p>
      </Row>
    );
  }
  return (
    <Row label="Your phone">
      <p className="lead">Text from Apple’s Messages app instead of this page.</p>
      <p>A service called Photon carries the texts. It can read them, including your address and payment links.</p>
      <PhoneForm />
    </Row>
  );
}
