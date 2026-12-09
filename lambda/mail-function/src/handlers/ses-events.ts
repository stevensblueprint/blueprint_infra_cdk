import type { Context, EventBridgeEvent } from "aws-lambda";
import { errorInfo, logger } from "../log.js";
import { runtime } from "../runtime.js";
import { issuePaths, SesEventDetailSchema } from "../schemas.js";

/**
 * EventBridge delivery of SES events for the Blueprint Mail configuration set. A thrown error makes
 * Lambda retry; after the retries the event lands in the alarmed dead-letter queue.
 */
export const handler = async (event: EventBridgeEvent<string, unknown>, context?: Context): Promise<void> => {
  if (context) logger.addContext(context);
  const parsed = SesEventDetailSchema.safeParse(event.detail);
  if (!parsed.success) {
    logger.error("SES event has an unexpected shape", { eventId: event.id, invalidFields: issuePaths(parsed.error) });
    throw new Error("SES event has an unexpected shape");
  }
  const { service } = await runtime();
  try {
    const result = await service.applySesEvent(parsed.data);
    logger.info("ses event", { eventId: event.id, eventType: parsed.data.eventType, providerMessageId: parsed.data.mail?.messageId, result });
  } catch (err) {
    logger.error("ses event failed", { eventId: event.id, eventType: parsed.data.eventType, providerMessageId: parsed.data.mail?.messageId, error: errorInfo(err) });
    throw err;
  }
};
