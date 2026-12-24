/** The console runs on the owner's machine, so the server's time zone is the owner's. */
const DAY_TIME = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric" });
const CLOCK = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" });

/** ICU puts a narrow no-break space before AM and PM, and browsers and Node do not agree on it. */
const plainSpaces = (text: string) => text.replace(/[\u202f\u00a0]/g, " ");

export const formatDayTime = (iso: string) => plainSpaces(DAY_TIME.format(new Date(iso)));
export const formatDay = (iso: string) => plainSpaces(DAY.format(new Date(iso)));
export const formatClock = (iso: string) => plainSpaces(CLOCK.format(new Date(iso)));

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
