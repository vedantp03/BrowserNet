import { encode } from "uqr";
import { formatPhone } from "../lib/format.ts";
import { Row, Sheet } from "./sheet.tsx";

/** One path for all the dark squares. */
function QrCode({ text, label }: { text: string; label: string }) {
  const { data, size } = encode(text, { ecc: "M", border: 4 });
  const squares = data.flatMap((row, y) => row.flatMap((isDark, x) => (isDark ? [`M${x} ${y}h1v1h-1z`] : [])));
  return (
    <svg className="qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <path fill="#ffffff" d={`M0 0h${size}v${size}h-${size}z`} />
      <path fill="#000000" d={squares.join("")} />
    </svg>
  );
}

/** What somebody has to text before BrowserNet can text them. */
export function FirstText({ number, text, phone, isNew }: { number: string; text: string; phone: string; isNew: boolean }) {
  // The form that Messages understands on iPhones and Macs. It is not the one in the standard.
  const address = `sms:${number}&body=${encodeURIComponent(text)}`;
  return (
    <Sheet tone="asks">
      <Row label={isNew ? "Your first text" : "Text this"}>
        <a className="button button-primary only-touch" href={address}>
          Open Messages
        </a>
        <div className="only-mouse">
          <QrCode text={`SMSTO:${number}:${text}`} label={`A code for your phone's camera. It opens a text to ${formatPhone(number)}.`} />
          <p>Point your iPhone’s camera at this, and send the text that it opens.</p>
        </div>
        <p>
          Or text “{text}” to{" "}
          <a className="nowrap" href={address}>
            {formatPhone(number)}
          </a>{" "}
          yourself.
        </p>
        <p className="note">Send it from {phone}. Your code comes back in the same conversation.</p>
      </Row>
    </Sheet>
  );
}

/** For a phone that was sent too many codes. Only whoever holds it can ask this way, so nobody else can keep them out. */
export function AskByText({ text, phone }: { text: string; phone: string }) {
  return (
    <Sheet tone="asks">
      <Row label="Text this">
        <p className="to-text">{text}</p>
        <p>Send it from {phone}, in your conversation with BrowserNet. Your code comes back there.</p>
      </Row>
    </Sheet>
  );
}
