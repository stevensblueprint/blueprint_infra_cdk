import type { Context, SQSBatchResponse, SQSEvent } from "aws-lambda";
import { S3BlobStore } from "../blobs.js";
import { errorInfo, logger } from "../log.js";
import { runtime } from "../runtime.js";
import { issuePaths, ReceiptEnvelopeSchema } from "../schemas.js";

const blobs = new S3BlobStore();

export const handler = async (event: SQSEvent, context?: Context): Promise<SQSBatchResponse> => {
  if (context) logger.addContext(context);
  const { service, config } = await runtime();
  const batchItemFailures: SQSBatchResponse["batchItemFailures"] = [];
  for (const record of event.Records) {
    try {
      let body: unknown;
      try {
        body = JSON.parse(record.body);
      } catch {
        throw new Error("Queue message is not JSON");
      }
      const parsed = ReceiptEnvelopeSchema.safeParse(body);
      if (!parsed.success) {
        logger.error("queue message has an unexpected shape", { sqsMessageId: record.messageId, invalidFields: issuePaths(parsed.error) });
        throw new Error("Queue message has an unexpected shape");
      }
      const envelope = parsed.data;
      const result = await service.ingest(envelope, () =>
        blobs.get({ bucket: config.inboundBucket, key: `${config.inboundPrefix}${envelope.sesMessageId}` }),
      );
      logger.info("ingested", { sesMessageId: envelope.sesMessageId, ...result });
    } catch (err) {
      logger.error("ingest failed", { sqsMessageId: record.messageId, error: errorInfo(err) });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
};
