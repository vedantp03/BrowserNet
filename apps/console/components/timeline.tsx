import type { Audit } from "../lib/api.ts";
import { type TimelineOf, toTimeline } from "../lib/timeline.ts";
import { localTimes } from "../lib/times.ts";

export async function Timeline({ audit, of }: { audit: Audit | null; of: TimelineOf }) {
  const times = await localTimes();
  const entries = audit ? toTimeline(audit.events, of) : [];
  return (
    <section aria-labelledby="timeline-heading" className="block">
      <h2 id="timeline-heading">What happened</h2>
      {audit === null && <p>The record of this purchase could not be loaded. Reload the page to try again.</p>}
      <ol className="timeline">
        {entries.map((entry, index) => {
          const day = times.day(entry.at);
          const previous = entries[index - 1];
          return (
            <li key={entry.seq}>
              {(!previous || times.day(previous.at) !== day) && <p className="timeline-day">{day}</p>}
              <time dateTime={entry.at}>{times.clock(entry.at)}</time>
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
