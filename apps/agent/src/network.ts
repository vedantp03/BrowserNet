import { fetchWhole } from "@browsernet/contracts";
import { z } from "zod";

/** As long as BrowserNet allows. */
const WAIT_SECONDS = 25;
const TIMEOUT_MS = 45_000;
const FIRST_PAUSE_MS = 1_000;
/** BrowserNet waits for an agent that it knows for 45 seconds and more, but not much more. */
const MAX_PAUSE_MS = 10_000;

const ResultSchema = z.object({ result: z.object({ isError: z.boolean().optional(), content: z.array(z.object({ text: z.string().optional() })).default([]), structuredContent: z.unknown().optional() }) });
const NextSchema = z.object({
  is_chosen: z.boolean(),
  text: z.object({ text_id: z.string(), text: z.string(), how_to_answer: z.string(), seconds_left: z.number() }).nullable(),
  is_over: z.boolean(),
});
const AnsweredSchema = z.object({ is_delivered: z.boolean() });

export interface IncomingText {
  id: string;
  text: string;
  instructions: string;
  /** Nobody waits for the answer after that. */
  msLeft: number;
}

export interface BrowserNet {
  /**
   * The next text, or null when none came. With `isFirst` it does not wait for one for long. Waits out any
   * trouble with the connection. BrowserNet has to know the text that is worked on, or it would send that again.
   */
  next(options: { isFirst: boolean; workingOn: string | null }, signal: AbortSignal): Promise<{ isChosen: boolean; text: IncomingText | null; isOver: boolean }>;
  /** False when nobody waits for it any more. */
  answer(id: string, text: string, isProblem: boolean, signal: AbortSignal): Promise<boolean>;
}

/** It answered, and trying again would not change that. */
export class Refused extends Error {}
/** Worth another try. */
class Trouble extends Error {}

export const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

export interface BrowserNetOptions {
  mcpUrl: string;
  /** A key that is good now. With `isRefused`, the last one was not. */
  key: (isRefused: boolean) => Promise<string>;
  onTrouble: () => void;
  onReturn: () => void;
  firstPauseMs?: number;
}

/** Talks to BrowserNet the way every agent does, through its tools. */
export function createBrowserNet({ mcpUrl, key, onTrouble, onReturn, firstPauseMs = FIRST_PAUSE_MS }: BrowserNetOptions): BrowserNet {
  let count = 0;
  let isTroubled = false;

  async function once<S extends z.ZodType>(schema: S, tool: string, args: Record<string, unknown>, signal: AbortSignal, isRefused = false): Promise<z.output<S>> {
    const credential = await key(isRefused);
    let status: number;
    let body: string;
    try {
      const response = await fetchWhole(new URL(mcpUrl), {
        method: "POST",
        headers: { accept: "application/json, text/event-stream", "content-type": "application/json", authorization: `Bearer ${credential}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: (count += 1), method: "tools/call", params: { name: tool, arguments: args } }),
        redirect: "error",
        signal,
        timeoutMs: TIMEOUT_MS,
      });
      status = response.status;
      body = response.body.toString("utf8");
    } catch (error) {
      signal.throwIfAborted();
      throw new Trouble("no answer", { cause: error });
    }
    if (status === 401 && !isRefused) return once(schema, tool, args, signal, true);
    if (status === 401) throw new Refused("BrowserNet does not accept this sign-in.");
    if (status !== 200) throw new Trouble(`HTTP status ${status}`);
    let answer: z.output<typeof ResultSchema>;
    try {
      answer = ResultSchema.parse(JSON.parse(body));
    } catch (error) {
      throw new Trouble("an unreadable answer", { cause: error });
    }
    // The tools say so when BrowserNet itself is not there for a moment, such as during an update.
    if (answer.result.isError === true) throw new Trouble(answer.result.content[0]?.text ?? "an error");
    const parsed = schema.safeParse(answer.result.structuredContent);
    if (!parsed.success) throw new Trouble("an answer in an unexpected shape");
    return parsed.data;
  }

  async function call<S extends z.ZodType>(schema: S, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<z.output<S>> {
    for (let wait = firstPauseMs; ; wait = Math.min(wait * 2, MAX_PAUSE_MS)) {
      try {
        const answer = await once(schema, tool, args, signal);
        if (isTroubled) onReturn();
        isTroubled = false;
        return answer;
      } catch (error) {
        if (!(error instanceof Trouble)) throw error;
        // One lost answer is nothing to tell anybody about.
        if (wait > firstPauseMs && !isTroubled) {
          isTroubled = true;
          onTrouble();
        }
        await pause(wait, signal);
      }
    }
  }

  return {
    async next({ isFirst, workingOn }, signal) {
      const { is_chosen: isChosen, text, is_over: isOver } = await call(NextSchema, "wait_for_text", { timeout_seconds: isFirst ? 1 : WAIT_SECONDS, working_on: workingOn }, signal);
      return { isChosen, text: text === null ? null : { id: text.text_id, text: text.text, instructions: text.how_to_answer, msLeft: text.seconds_left * 1_000 }, isOver };
    },
    async answer(id, text, isProblem, signal) {
      return (await call(AnsweredSchema, "answer_text", { text_id: id, text, is_problem: isProblem }, signal)).is_delivered;
    },
  };
}
