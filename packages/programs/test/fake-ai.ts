import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { z } from "zod";

/**
 * Stands in for the AI behind an agent program, in the four languages that they speak. It keeps what each
 * program offers it, so a test can tell what a real one would be able to do, and it answers what it is told to.
 */

/** `run` is for Codex, whose AI writes JavaScript that calls the tools. */
export type Step = { say: string } | { use: string; with: Record<string, unknown> } | { run: string } | { hang: true };

/** What a program sent to its AI. */
export interface Asked {
  path: string;
  /** Every tool that the AI could use now, by the name that the program gives it. */
  tools: string[];
  /** Whom the program says that it is. */
  key: string;
  /** All of it, so that a test can look for words that must or must not be there. */
  body: string;
}

export interface FakeAi {
  url: string;
  asked: Asked[];
  /** One for each request that offers tools, in order. After the last one it says "Done." */
  steps: Step[];
  close(): Promise<void>;
}

const NamedSchema = z.looseObject({ type: z.string().optional(), name: z.string().optional(), function: z.looseObject({ name: z.string() }).optional(), tools: z.array(z.looseObject({ name: z.string().optional() })).optional(), functionDeclarations: z.array(z.looseObject({ name: z.string() })).optional() });
const BodySchema = z.looseObject({
  tools: z.array(NamedSchema).optional(),
  /** Codex sends its tools as a part of the conversation. */
  input: z.array(z.looseObject({ type: z.string().optional(), tools: z.array(NamedSchema).optional() })).optional().catch(undefined),
});

/** A tool can be named by itself, stand in a group of its own, or only have a kind. */
function namesOf(tool: z.infer<typeof NamedSchema>): string[] {
  if (tool.functionDeclarations !== undefined) return tool.functionDeclarations.map(({ name }) => name);
  if (tool.tools !== undefined) return tool.tools.map(({ name }) => `${tool.name ?? tool.type ?? ""}/${name ?? ""}`);
  return [tool.function?.name ?? tool.name ?? tool.type ?? "unnamed"];
}

export async function startFakeAi(): Promise<FakeAi> {
  const asked: Asked[] = [];
  const steps: Step[] = [];
  let count = 0;

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks);
      const encoding = request.headers["content-encoding"];
      const body = (encoding === "zstd" ? zstdDecompressSync(raw) : encoding === "gzip" ? gunzipSync(raw) : raw).toString("utf8");
      const path = request.url ?? "";
      if (request.method !== "POST") return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [], models: [] }));
      let parsed: z.infer<typeof BodySchema> = {};
      try {
        parsed = BodySchema.parse(JSON.parse(body));
      } catch {
        // Not for the AI at all.
      }
      const tools = [...(parsed.tools ?? []), ...(parsed.input ?? []).flatMap(({ type, tools: more }) => (type === "additional_tools" ? (more ?? []) : []))].flatMap(namesOf);
      const { authorization, "x-api-key": key } = request.headers;
      asked.push({ path, tools, key: authorization ?? String(key), body });
      // Programs also ask for a title and the like, which offers no tools.
      const step = tools.length === 0 ? { say: "Shopping" } : (steps.shift() ?? { say: "Done." });
      if ("hang" in step) return;
      const named = "use" in step ? { ...step, use: tools.find((name) => name === step.use || name.endsWith(step.use)) ?? step.use } : step;
      answer(path, named, parsed["stream"] === true || path.includes("stream"), `call_${(count += 1)}`, response);
    });
  });
  // Codex tries a socket first, and goes on without one when it hears this.
  server.on("upgrade", (_request, socket) => void socket.end("HTTP/1.1 426 Upgrade Required\r\nconnection: close\r\ncontent-length: 0\r\n\r\n"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    asked,
    steps,
    async close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

const USAGE = { input_tokens: 10, output_tokens: 5 };

function answer(path: string, step: Exclude<Step, { hang: true }>, isStream: boolean, id: string, response: ServerResponse): void {
  const send = (whole: unknown, events: { event?: string; data: unknown }[], end = ""): void => {
    if (!isStream) return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(whole));
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const { event, data } of events) response.write(`${event === undefined ? "" : `event: ${event}\n`}data: ${JSON.stringify(data)}\n\n`);
    response.end(end);
  };

  if (path.includes("/responses")) {
    const [namespace, name] = "use" in step && step.use.includes("/") ? step.use.split("/") : [undefined, "use" in step ? step.use : ""];
    const item =
      "say" in step
        ? { type: "message", role: "assistant", id: `msg_${id}`, content: [{ type: "output_text", text: step.say }] }
        : "run" in step
          ? { type: "custom_tool_call", id: `ctc_${id}`, call_id: id, name: "exec", namespace: "functions", input: step.run }
          : { type: "function_call", id: `fc_${id}`, call_id: id, name, arguments: JSON.stringify(step.with), ...(namespace !== undefined && { namespace }) };
    const whole = { id: `resp_${id}`, object: "response", status: "completed", output: [item], usage: { ...USAGE, total_tokens: 15 } };
    const events = [{ type: "response.created", response: { id: whole.id } }, { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: whole }];
    return send(whole, events.map((data) => ({ event: data.type, data })));
  }
  if (path.includes("/chat/completions")) {
    if ("run" in step) throw new Error("only Codex runs JavaScript");
    const message = "say" in step ? { role: "assistant", content: step.say } : { role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: step.use, arguments: JSON.stringify(step.with) } }] };
    const finish = "say" in step ? "stop" : "tool_calls";
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    const base = { id: `chat_${id}`, object: "chat.completion.chunk", created: 1, model: "fake" };
    return send({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage }, [{ data: { ...base, choices: [{ index: 0, delta: message, finish_reason: null }] } }, { data: { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage } }], "data: [DONE]\n\n");
  }
  if (path.includes("enerateContent")) {
    if ("run" in step) throw new Error("only Codex runs JavaScript");
    const part = "say" in step ? { text: step.say } : { functionCall: { name: step.use, args: step.with } };
    const whole = { candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } };
    return send(whole, [{ data: whole }]);
  }
  if (path.includes("/messages")) {
    if ("run" in step) throw new Error("only Codex runs JavaScript");
    const block = "say" in step ? { type: "text", text: step.say } : { type: "tool_use", id, name: step.use, input: step.with };
    const stop = "say" in step ? "end_turn" : "tool_use";
    const message = { id: `msg_${id}`, type: "message", role: "assistant", model: "claude-fake", content: [block], stop_reason: stop, stop_sequence: null, usage: USAGE };
    const events = [
      { type: "message_start", message: { ...message, content: [], stop_reason: null } },
      { type: "content_block_start", index: 0, content_block: "say" in step ? { type: "text", text: "" } : { ...block, input: {} } },
      { type: "content_block_delta", index: 0, delta: "say" in step ? { type: "text_delta", text: step.say } : { type: "input_json_delta", partial_json: JSON.stringify(step.with) } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: USAGE },
      { type: "message_stop" },
    ];
    return send(message, events.map((data) => ({ event: data.type, data })));
  }
  response.writeHead(404, { "content-type": "application/json" }).end("{}");
}
