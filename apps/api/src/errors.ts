import { CatalogError, type CatalogErrorCode, ServiceError, type ServiceErrorCode } from "@browsernet/contracts";
import { z } from "zod";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

const SERVICE_STATUS: Record<ServiceErrorCode, number> = {
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  INVALID_REQUEST: 400,
  IDEMPOTENCY_CONFLICT: 409,
  QUOTE_CHANGED: 409,
  WRONG_STATE: 409,
  TOO_MANY_WAITING: 429,
  TOO_MANY_REQUESTS: 429,
};

const CATALOG_STATUS: Record<CatalogErrorCode, number> = { NOT_FOUND: 404, UNAVAILABLE: 503, RATE_LIMITED: 429 };

const FrameworkErrorSchema = z.object({ code: z.string().startsWith("FST_ERR_"), statusCode: z.number().int().min(400).max(499) });

/** Fixed wording for errors Fastify raises itself, because its own messages can repeat parts of the request. */
const FRAMEWORK_ERRORS: Record<number, { code: string; message: string }> = {
  413: { code: "PAYLOAD_TOO_LARGE", message: "The request body is too large" },
  415: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Send the body as application/json" },
};

/** The error to send to the client, or null when it is unexpected and must stay generic. */
export function toApiError(error: unknown): ApiError | null {
  if (error instanceof ApiError) return error;
  if (error instanceof ServiceError) return new ApiError(SERVICE_STATUS[error.code], error.code, error.message);
  if (error instanceof CatalogError) return new ApiError(CATALOG_STATUS[error.code], error.code, error.message);
  const framework = FrameworkErrorSchema.safeParse(error);
  if (framework.success) {
    const { statusCode } = framework.data;
    const known = FRAMEWORK_ERRORS[statusCode];
    return new ApiError(statusCode, known?.code ?? "INVALID_REQUEST", known?.message ?? "The request is not valid");
  }
  return null;
}

/** Any run long enough to be a card number, with or without separators. */
const LONG_DIGIT_RUN = /\d(?:[ -]?\d){11,}/g;

/**
 * For the operator's log. It never contains the request, and digit runs are masked in case a
 * dependency put request or row values into its error message.
 */
export function describeUnexpected(error: unknown): string {
  if (!(error instanceof Error)) return `non-error value of type ${typeof error}`;
  const frames = (error.stack ?? "").split("\n").filter((line) => /^\s+at /.test(line));
  const message = error.message.replace(LONG_DIGIT_RUN, "[digits]").replace(/\s+/g, " ").slice(0, 500);
  return [`${error.name}: ${message}`, ...frames].join("\n");
}
