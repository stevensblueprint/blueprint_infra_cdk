import type { Context } from "aws-lambda";
import { errorInfo, logger } from "../log.js";
import { runtime } from "../runtime.js";

/**
 * Daily EventBridge schedule: deletes conversations that have been in Trash longer than the
 * retention period (`MailService.purgeTrash`). A thrown error makes Lambda retry; tomorrow's run
 * picks up anything left either way.
 */
export const handler = async (_event: unknown, context?: Context): Promise<void> => {
  if (context) logger.addContext(context);
  const { service } = await runtime();
  try {
    const result = await service.purgeTrash();
    logger.info("trash purge", result);
  } catch (err) {
    logger.error("trash purge failed", { error: errorInfo(err) });
    throw err;
  }
};
