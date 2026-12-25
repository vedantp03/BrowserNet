/** A line may end before an option of a command, and not between its dashes and its name. */
export const unbroken = (text: string) => text.split(/( --?[a-z-]+)/i).map((part, i) => (i % 2 === 0 ? part : [" ", <span key={i} className="nowrap">{part.slice(1)}</span>]));
