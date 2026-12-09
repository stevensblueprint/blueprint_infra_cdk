import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import type { Context, SESEvent } from "aws-lambda";
import type { ReceiptEnvelope } from "../domain.js";
import { logger } from "../log.js";

const sqs = new SQSClient({});
const accepted = new Set(
  (process.env.MAILBOX_ADDRESSES ?? "")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean),
);

/** Builds the queue message from the SES receipt event. Exported for tests. */
export function envelopeFrom(record: SESEvent["Records"][number]): ReceiptEnvelope | undefined {
  const { mail, receipt } = record.ses;
  const recipients = receipt.recipients.map((r) => r.toLowerCase()).filter((r) => accepted.has(r));
  if (recipients.length === 0) return undefined;
  return {
    sesMessageId: mail.messageId,
    recipients,
    timestamp: receipt.timestamp ?? mail.timestamp,
    verdicts: {
      spam: receipt.spamVerdict?.status,
      virus: receipt.virusVerdict?.status,
      spf: receipt.spfVerdict?.status,
      dkim: receipt.dkimVerdict?.status,
      dmarc: receipt.dmarcVerdict?.status,
    },
  };
}

/**
 * Invoked by the Blueprint Mail receipt rule (after the legacy rule stored the raw message).
 * Copies envelope metadata only; never reads or logs message content.
 */
export const handler = async (event: SESEvent, context?: Context): Promise<void> => {
  if (context) logger.addContext(context);
  for (const record of event.Records) {
    const envelope = envelopeFrom(record);
    if (!envelope) continue;
    await sqs.send(new SendMessageCommand({ QueueUrl: process.env.INGEST_QUEUE_URL, MessageBody: JSON.stringify(envelope) }));
    logger.info("queued", { sesMessageId: envelope.sesMessageId, recipients: envelope.recipients.length });
  }
};
