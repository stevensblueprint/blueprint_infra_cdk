import type { ApiError, ConversationSummary, Template } from "./api-types.js";

export type ErrorCode = ApiError["error"]["code"];

const STATUS: Record<ErrorCode, number> = {
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  send_in_progress: 409,
  invalid: 422,
  quota_exceeded: 429,
  mailbox_unavailable: 503,
  internal: 500,
};

export class AppError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly current?: ConversationSummary | Template,
  ) {
    super(message);
    this.status = STATUS[code];
  }

  toBody(): ApiError {
    return { error: { code: this.code, message: this.message, ...(this.current ? { current: this.current } : {}) } };
  }
}

export const notFound = () => new AppError("not_found", "Not found");
export const invalid = (message: string) => new AppError("invalid", message);
