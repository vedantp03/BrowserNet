import type { StoreAccountStatus } from "@browsernet/contracts";
import { connectShop, disconnectShop } from "../app/connections/actions.ts";
import { plainText } from "../lib/text.ts";
import { localTimes } from "../lib/times.ts";
import { ActionButton } from "./action-button.tsx";
import { Countdown } from "./countdown.tsx";
import { ExternalLink } from "./external-link.tsx";
import { Row, Sheet } from "./sheet.tsx";

function Problem({ text }: { text: string | null }) {
  return text === null ? null : <p className="callout">{plainText(text, 300)}</p>;
}

/** What is left to do while no account is connected. The sign-in happens on Shop's own page. */
export function ConnectShop({ account, now }: { account: StoreAccountStatus; now: number }) {
  if (account.state === "connecting" && account.signIn) {
    const { url, code, expiresAt } = account.signIn;
    return (
      <>
        <p>
          Allow BrowserNet on Shop’s page.
          {code !== null && (
            <>
              {" "}
              Shop shows a code. Only continue if it is <strong className="code">{plainText(code, 40)}</strong>
            </>
          )}
        </p>
        <ExternalLink url={url} button="primary">
          Open Shop
        </ExternalLink>
        <Countdown expiresAt={expiresAt} now={now} what={code === null ? "This link" : "This code"} />
        <ActionButton action={disconnectShop} busy="Stopping">
          Stop connecting
        </ActionButton>
      </>
    );
  }
  return (
    <>
      <p>Shop is Shopify’s shopping app. BrowserNet uses your account there to fill in your delivery address and to follow your orders. You sign in on Shop’s own page, and BrowserNet never sees your password or your cards.</p>
      <Problem text={account.problem} />
      <ActionButton action={connectShop} busy="Opening Shop" primary>
        Connect Shop
      </ActionButton>
    </>
  );
}

/** The owner's account at Shop, which knows where orders go. */
export async function StoreAccountSheet({ account, now }: { account: StoreAccountStatus; now: number }) {
  const { dayTime } = await localTimes();
  if (account.state === "connected") {
    return (
      <Sheet>
        <Row label="Delivers to">
          {account.deliverTo === null ? (
            <p className="lead">{account.problem === null ? "Your Shop account has no address. Add one in Shop before you buy anything." : "Not known right now."}</p>
          ) : (
            <p className="lead">
              <bdi>{plainText(account.deliverTo, 400)}</bdi>
            </p>
          )}
          <Problem text={account.problem} />
          {account.deliverTo !== null && <p className="note">This is the preferred address in your Shop account. Change it there.</p>}
        </Row>
        <Row label="Connection">
          {account.connectedAt !== null && <p>Connected on {dayTime(account.connectedAt)}.</p>}
          {account.expiresAt !== null && <p>Shop ends it on {dayTime(account.expiresAt)}. You can then connect it again.</p>}
          <ExternalLink url={account.manageUrl}>Manage it at Shop</ExternalLink>
          <ActionButton action={disconnectShop} busy="Disconnecting" label="Disconnect Shop" confirm="Disconnect Shop? Your agents cannot buy anything, and BrowserNet cannot follow your orders, until you connect it again.">
            Disconnect
          </ActionButton>
        </Row>
      </Sheet>
    );
  }
  return (
    <Sheet tone="asks">
      <Row label="Next step">
        <p className="lead">{account.state === "expired" ? "Your Shop sign-in has ended. Connect it again." : "Connect your Shop account."}</p>
        <ConnectShop account={account} now={now} />
      </Row>
    </Sheet>
  );
}
