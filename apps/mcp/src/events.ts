import { TextEventsEndSchema, TextEventsSchema } from "@browsernet/contracts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type ApiClient, ApiRejection } from "./client.ts";

const TEXT_RECEIVED = "text.received";
/** From OpenAI's guide to MCP Events. The SDK does not know the extension yet. */
const CALLBACK_FAILED = -32015;

const EVENT = {
  name: TEXT_RECEIVED,
  description:
    "The owner has texted BrowserNet, and waits on their phone for your answer. Only for when they have asked you to answer their texts. The event does not hold the text: call wait_for_text to get it with how to answer, send the answer with answer_text, and call wait_for_text again until nothing has come a few times in a row.",
  delivery: ["webhook"],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  payloadSchema: { type: "object", properties: { text_id: { type: "string", description: "Which text it is" } }, required: ["text_id"], additionalProperties: false },
};

const DeliverySchema = TextEventsSchema.omit({ ttlMs: true }).extend({ mode: z.literal("webhook") });
const WhichSchema = z.object({ name: z.literal(TEXT_RECEIVED), arguments: z.strictObject({}).nullish() });
const SubscribeSchema = WhichSchema.extend({ delivery: DeliverySchema, ttlMs: TextEventsSchema.shape.ttlMs });
const UnsubscribeSchema = WhichSchema.extend({ delivery: z.object({ mode: z.literal("webhook"), url: TextEventsEndSchema.shape.url }) });

/** What it says can end up in front of the owner. */
const REFUSALS = {
  not_chosen: 'The owner has not chosen you to answer their texts. They can do that on the Texts page of BrowserNet, under "Who answers". Subscribe again after that.',
  too_many: "This agent already watches for texts in too many places. End one of them first.",
};

function parse<T extends z.ZodType>(schema: T, params: unknown): z.output<T> {
  const parsed = schema.safeParse(params);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  throw new McpError(ErrorCode.InvalidParams, `${issue?.path.join(".") || "params"}: ${issue?.message ?? "not valid"}`);
}

async function passedOn<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw new McpError(ErrorCode.InternalError, error instanceof ApiRejection ? error.message : "BrowserNet did not answer. Try again in a moment.");
  }
}

/** MCP Events: how an app such as ChatGPT learns that the owner has texted, without asking all the time. */
export function registerEvents({ server }: McpServer, api: ApiClient): void {
  const capabilities = { tools: {}, events: {} };
  server.registerCapabilities(capabilities);
  const params = z.unknown().optional();

  server.setRequestHandler(z.object({ method: z.literal("events/list"), params }), async () => ({ events: [EVENT] }));

  server.setRequestHandler(z.object({ method: z.literal("events/subscribe"), params }), async (request, { signal }) => {
    const { delivery, ttlMs } = parse(SubscribeSchema, request.params);
    const answer = await passedOn(api.sendEvents({ url: delivery.url, secret: delivery.secret, ...(ttlMs !== undefined && { ttlMs }) }, signal));
    if (!("problem" in answer)) return { ...answer, cursor: null, truncated: false };
    const { problem } = answer;
    if (problem === "not_chosen" || problem === "too_many") throw new McpError(ErrorCode.InvalidRequest, REFUSALS[problem]);
    throw new McpError(CALLBACK_FAILED, "CallbackEndpointError", { reason: problem });
  });

  server.setRequestHandler(z.object({ method: z.literal("events/unsubscribe"), params }), async (request, { signal }) => {
    await passedOn(api.endEvents(parse(UnsubscribeSchema, request.params).delivery.url, signal));
    return {};
  });
}
