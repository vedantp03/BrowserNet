/** Where a browser says which time zone it is in. */
export const ZONE_COOKIE = "browsernet_zone";

export interface Zone {
  name: string;
  /** Nobody has said it yet, so the times have to say which one they are in. */
  isGuess: boolean;
}

/** The server's own time zone stands in. That is right for a console on the owner's computer, and only a guess on the internet. */
export function zoneFrom(cookie: string | undefined, isElsewhere: boolean): Zone {
  try {
    if (cookie !== undefined) {
      new Intl.DateTimeFormat("en-US", { timeZone: cookie });
      return { name: cookie, isGuess: false };
    }
  } catch {
    // Not a time zone that is known here.
  }
  return { name: Intl.DateTimeFormat().resolvedOptions().timeZone, isGuess: isElsewhere };
}

/** Writes times the way they are on the clock of the person who reads them. */
export interface Times {
  dayTime(iso: string): string;
  day(iso: string): string;
  clock(iso: string): string;
}

/** ICU puts a narrow no-break space before AM and PM, and browsers and Node do not agree on it. */
const plainSpaces = (text: string) => text.replace(/[\u202f\u00a0]/g, " ");

export function timesIn({ name, isGuess }: Zone): Times {
  const writer = (options: Intl.DateTimeFormatOptions) => {
    const format = new Intl.DateTimeFormat("en-US", { timeZone: name, ...options });
    return (iso: string): string => plainSpaces(format.format(new Date(iso)));
  };
  const zone = isGuess ? ({ timeZoneName: "short" } as const) : {};
  return {
    dayTime: writer({ month: "short", day: "numeric", hour: "numeric", minute: "2-digit", ...zone }),
    day: writer({ weekday: "long", month: "long", day: "numeric" }),
    clock: writer({ hour: "numeric", minute: "2-digit", second: "2-digit", ...zone }),
  };
}

/** "9:41", or "1:02:05" from an hour up. Rounds down, so it never promises time that is not there. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return "under 1 second";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** Never rounds a rate up to 100% or down to 0% when it is not exactly that. */
export function formatRate(rate: number | null): string {
  if (rate === null) return "No data yet";
  const percent = rate * 100;
  if (percent > 99.9 && percent < 100) return "over 99.9%";
  if (percent > 0 && percent < 0.1) return "under 0.1%";
  return `${Number(percent.toFixed(1))}%`;
}

/** A number in the way that Americans write theirs. Others stay as they are. */
export const formatPhone = (number: string): string => number.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "+1 ($1) $2-$3");

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
