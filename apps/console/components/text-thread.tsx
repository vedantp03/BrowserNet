import type { TextConversation, TextMessage } from "@browsernet/contracts";
import { Fragment } from "react";
import { plainText, safeLink } from "../lib/text.ts";
import { localTimes } from "../lib/times.ts";

/** Texts that follow each other within this time share one time above them. */
const PAUSE_MS = 15 * 60_000;
const LINK_LENGTH = 48;

function Line({ text }: { text: string }) {
  const link = /^https?:\/\/\S+$/.test(text) ? safeLink(text) : null;
  if (link === null) return plainText(text, 4_000);
  return (
    <a href={link.href} target="_blank" rel="noopener noreferrer">
      {plainText(link.href.replace(/^https?:\/\//, ""), LINK_LENGTH)}
    </a>
  );
}

function Text({ message: { from, text } }: { message: TextMessage }) {
  return (
    <li className={from === "owner" ? "text text-owner" : "text"}>
      <span className="visually-hidden">{from === "owner" ? "You: " : "BrowserNet: "}</span>
      {/* BrowserNet puts each address on a line of its own. What the owner wrote stays as it is. */}
      {from === "owner"
        ? plainText(text, 4_000)
        : text.split("\n").map((line, index) => (
            <Fragment key={index}>
              {index > 0 && "\n"}
              <Line text={line} />
            </Fragment>
          ))}
    </li>
  );
}

export async function TextThread({ conversation: { messages, working } }: { conversation: TextConversation }) {
  const { dayTime } = await localTimes();
  return (
    // Focusable, because it scrolls.
    <section className="thread" aria-label="Conversation" tabIndex={0}>
      {messages.length === 0 ? (
        <p className="thread-empty">Text what you want and the most you want to pay, such as: quiet wireless keyboard under $70</p>
      ) : (
        <div role="log">
          <ol>
            {messages.map((message, index) => {
              const earlier = messages[index - 1];
              return (
                <Fragment key={message.id}>
                  {(earlier === undefined || Date.parse(message.at) - Date.parse(earlier.at) > PAUSE_MS) && (
                    <li className="thread-time note">
                      <time dateTime={message.at}>{dayTime(message.at)}</time>
                    </li>
                  )}
                  <Text message={message} />
                </Fragment>
              );
            })}
            {working && <li className="text text-working">Working on it...</li>}
          </ol>
        </div>
      )}
    </section>
  );
}
