import { BY_TEXT } from "@browsernet/contracts";
import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { Consent } from "@/components/consent.tsx";
import { ProblemPage } from "@/components/problem.tsx";
import { Row, Sheet } from "@/components/sheet.tsx";
import { ConnectIdSchema } from "@/lib/api.ts";
import { loadConnectRequest, loadTextHelpers } from "@/lib/server.ts";
import { isPhone } from "@/lib/session.ts";
import { HOST_LENGTH, isNewPlace } from "@/lib/sign-ins.ts";
import { plainText } from "@/lib/text.ts";
import { localTimes } from "@/lib/times.ts";

export const metadata: Metadata = { title: "Connect an agent" };

function Gone() {
  return (
    <>
      <header className="page-head">
        <h1>This request is no longer open</h1>
        <p className="lede">It has expired or was already answered. To connect an agent, start again from its app.</p>
      </header>
      <p>
        <Link href="/connections">See your connections</Link>
      </p>
    </>
  );
}

/** Where an agent app sends the owner's browser. What the app says about itself is only a claim. */
export default async function ConnectPage({ params }: { params: Promise<{ id: string }> }) {
  const id = ConnectIdSchema.safeParse((await params).id);
  if (!id.success) return <Gone />;
  const loaded = await loadConnectRequest(id.data);
  if (!loaded.ok) return loaded.problem.kind === "service" && loaded.problem.code === "NOT_FOUND" ? <Gone /> : <ProblemPage problem={loaded.problem} />;

  const { appName, returnsTo, local, earlier, wantsTexts } = loaded.data;
  // It could also get them by being taken for the agent that has them now.
  const helpers = wantsTexts || earlier.length > 0 ? await loadTextHelpers() : null;
  if (helpers !== null && !helpers.ok) return <ProblemPage problem={helpers.problem} />;
  const answering = helpers?.data.available.find(({ id: option }) => option === helpers.data.chosen);
  const app = plainText(appName, 60);
  const address = plainText(returnsTo, HOST_LENGTH);
  const { dayTime } = await localTimes();
  const isElsewhere = local && isPhone((await headers()).get("user-agent"));
  const known = earlier.map((agent) => ({ id: agent.id, name: plainText(agent.name, 60), since: agent.disconnectedAt === null ? `Connected on ${dayTime(agent.connectedAt)}` : `Disconnected on ${dayTime(agent.disconnectedAt)}`, isNewPlace: isNewPlace({ returnsTo, local }, agent), answersTexts: !wantsTexts && agent.id === answering?.id }));
  return (
    <>
      <header className="page-head">
        <h1>
          Let <bdi>{wantsTexts && app.endsWith(BY_TEXT) ? app.slice(0, -BY_TEXT.length) : app}</bdi> shop for you{wantsTexts && " and answer your texts"}?
        </h1>
        <p className="lede">It could search for products, ask for purchases and follow its own orders. It could never approve or pay for one.</p>
      </header>
      <Sheet tone="asks">
        <Row label="Who asks">
          <p className="lead">
            <bdi>{app}</bdi>
          </p>
          <p className="note">The app chose this name itself.</p>
        </Row>
        <Row label="Where it is">
          {local ? (
            <>
              <p>{isElsewhere ? "An app on a computer" : "An app on this device"}</p>
              <p className="note">{address}</p>
              {isElsewhere && <p className="callout">It is easier to open this page on that computer. If you connect it here, you end on a page that does not load. Copy the address of that page, and paste it into the app on the computer.</p>}
            </>
          ) : (
            <>
              <p className="lead">
                <bdi>{address}</bdi>
              </p>
              <p className="callout">This is a website, not an app on this device. Only connect it if you know this address and started this there.</p>
            </>
          )}
        </Row>
        {wantsTexts && (
          <Row label="Your texts">
            <p>It would get what you text to BrowserNet, and answer you there. Your YES or NO to a price goes to BrowserNet alone.</p>
            {answering !== undefined && (
              <p className="callout">
                <bdi>{plainText(answering.name, 60)}</bdi> answers your texts now. It stops once you connect this one, also if it is the same agent on another computer.
              </p>
            )}
          </Row>
        )}
        <Row label="Your decision">
          <p>Only connect it if you just asked for this in that app yourself.</p>
          <Consent request={{ id: loaded.data.id, appName: app, earlier: known }} />
        </Row>
      </Sheet>
    </>
  );
}
