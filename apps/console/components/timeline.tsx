import type { Audit } from "../lib/api.ts";
import { formatClock, formatDay } from "../lib/format.ts";
import { toTimeline } from "../lib/timeline.ts";

export function Timeline({ audit, isPlay }: { audit: Audit | null; isPlay: boolean }) {
  const entries = audit ? toTimeline(audit.events, isPlay) : [];
  return (
    <section aria-labelledby="timeline-heading" className="block">
      <h2 id="timeline-heading">What happened</h2>
      {audit === null && <p>The record of this purchase could not be loaded. Reload the page to try again.</p>}
      <ol className="timeline">
        {entries.map((entry, index) => {
          const day = formatDay(entry.at);
          const previous = entries[index - 1];
          return (
            <li key={entry.seq}>
              {(!previous || formatDay(previous.at) !== day) && <p className="timeline-day">{day}</p>}
              <time dateTime={entry.at}>{formatClock(entry.at)}</time>
              <div>
                <p>{entry.text}</p>
                {entry.detail && <p className="note">{entry.detail}.</p>}
              </div>
            </li>
          );
        })}
      </ol>
      {audit?.intact && entries.length > 0 && <p className="note">Every entry is sealed to the one before it, and all the seals check out.</p>}
    </section>
  );
}
