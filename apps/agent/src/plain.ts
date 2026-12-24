import { stripVTControlCharacters } from "node:util";

/** What other programs report can hold characters that do something to a terminal. */
export const plainLine = (line: string): string => stripVTControlCharacters(line).replaceAll(/[^\P{Cc}\n\t]/gu, "");
