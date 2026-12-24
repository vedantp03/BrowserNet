import type { z } from "zod";

function valueIn(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Null when it is not JSON, or has another shape. Some people start a program through a script that says something first. */
export const parseJson = <T extends z.ZodType>(schema: T, text: string): z.output<T> | null => schema.safeParse(valueIn(text) ?? valueIn(text.slice(text.search(/^\{/m)))).data ?? null;

const QUOTED = String.raw`"(?:\\.|[^"\\])*"`;
const COMMENTS = new RegExp(String.raw`(${QUOTED})|//[^\n]*|/\*[^]*?\*/`, "g");
const LAST_COMMAS = new RegExp(String.raw`(${QUOTED})|,(?=\s*[}\]])`, "g");
/** For settings that people write by hand, with comments and a comma after the last entry. */
export function parseSettings<T extends z.ZodType>(schema: T, text: string): z.output<T> | null {
  const kept = (_: string, quoted: string | undefined): string => quoted ?? "";
  return parseJson(schema, text.replace(COMMENTS, kept).replace(LAST_COMMAS, kept));
}

/** For programs that write one JSON value per line. What has another shape is left out. */
export const parseLines = <T extends z.ZodType>(schema: T, text: string): z.output<T>[] => text.split("\n").flatMap((line) => parseJson(schema, line) ?? []);
