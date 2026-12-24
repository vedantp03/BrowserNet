/** Characters that show nothing, and the blank one that no `\s` finds. */
const UNSEEN = String.raw`\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800`;
const EMOJI = String.raw`\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)?`;
/** An emoji can need some of them to look as it was meant: a cook is a person, a joiner and a pan. */
const EMOJI_OR_UNSEEN = new RegExp(String.raw`(${EMOJI}(?:\u200D${EMOJI})*|[0-9#*]\uFE0F\u20E3)|[${UNSEEN}]+`, "gu");

/**
 * Replaces the characters that nobody sees, line breaks and tabs included. Words from strangers could hide
 * behind them, or push what follows out of sight. Remove lone surrogates before, because two of them can
 * become a character once nothing stands between them.
 */
export function replaceUnseen(text: string, by: "" | " "): string {
  return text.replace(EMOJI_OR_UNSEEN, (_found, emoji: string | undefined) => emoji ?? by);
}
