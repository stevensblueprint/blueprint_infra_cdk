import { Logger } from "@aws-lambda-powertools/logger";

/**
 * Structured JSON logs for every mail function. Log metadata only: IDs, counts, outcomes, error names
 * and HTTP status codes. Never message bodies, subjects, addresses, tokens or URLs with secrets.
 * `POWERTOOLS_DEV=true` (set by the local dev server) prints indented JSON; `POWERTOOLS_LOG_LEVEL`
 * changes the level (the tests use SILENT).
 */
export const logger = new Logger({ serviceName: "blueprint-mail" });

/**
 * An error reduced to its name and, for AWS SDK errors, the numeric HTTP status. Error messages are
 * dropped because they can quote request data (a JSON SyntaxError quotes the text it failed on, and an
 * SDK validation message can quote a key or address).
 */
export function errorInfo(err: unknown): { name: string; httpStatusCode?: number } {
  if (!(err instanceof Error)) return { name: typeof err };
  if (!("$metadata" in err)) return { name: err.name };
  const meta = err.$metadata;
  const status = typeof meta === "object" && meta !== null && "httpStatusCode" in meta && typeof meta.httpStatusCode === "number" ? meta.httpStatusCode : undefined;
  return { name: err.name, ...(status ? { httpStatusCode: status } : {}) };
}
