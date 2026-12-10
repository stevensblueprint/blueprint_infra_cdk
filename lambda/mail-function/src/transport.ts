import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { NodeHttpHandler } from "@smithy/node-http-handler";

export interface SendRawInput {
  /** The message's From header value, display name included: SES puts this in the delivered From header. */
  from: string;
  /** Envelope recipients (To + Cc). */
  recipients: string[];
  raw: Buffer;
  /**
   * SES message tags, published with every event for the message (`mail.tags`). Names and values:
   * ASCII letters, digits, `_` and `-`, up to 256 characters.
   */
  tags?: Record<string, string>;
}

/** Tag carrying our message ID, so an SES event finds its send even when the api never recorded it. */
export const SEND_TAG = "blueprint-message";

/**
 * `rejected` and `throttled` mean the provider definitely did not accept the message.
 * `unknown` means it may have; callers must not retry it automatically.
 */
export type SendOutcome =
  | { kind: "accepted"; providerMessageId: string }
  | { kind: "rejected" | "throttled" | "unknown"; message: string };

export interface MailTransport {
  sendRaw(input: SendRawInput): Promise<SendOutcome>;
  /** The Message-ID header recipients receive for an accepted message (the provider replaces ours). */
  rfcMessageId(providerMessageId: string): string;
}

const REJECTED = new Set([
  "MessageRejected",
  "MailFromDomainNotVerifiedException",
  "AccountSuspendedException",
  "SendingPausedException",
  "BadRequestException",
  "NotFoundException",
]);
const THROTTLED = new Set(["TooManyRequestsException", "LimitExceededException", "ThrottlingException"]);

export function classifySesError(err: unknown): SendOutcome {
  const name = (err as { name?: string })?.name ?? "";
  const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
  if (REJECTED.has(name)) return { kind: "rejected", message: `SES rejected the message (${name}).` };
  if (THROTTLED.has(name) || status === 429) return { kind: "throttled", message: "SES is throttling sends. Nothing was sent; try again shortly." };
  return { kind: "unknown", message: "No confirmation from SES. The message may or may not have been sent." };
}

const AWS_REGION = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;

/** The function's own region (set by Lambda). Sending and Message-IDs follow it; there is no default. */
export function regionFromEnv(env: Record<string, string | undefined> = process.env): string {
  const region = env.AWS_REGION;
  if (!region || !AWS_REGION.test(region)) throw new Error("AWS_REGION must be set to an AWS region");
  return region;
}

export class SesTransport implements MailTransport {
  readonly client: SESv2Client;
  constructor(
    private readonly configurationSet: string | undefined,
    readonly region: string,
  ) {
    // maxAttempts 1: an SDK retry after a timeout could send the same message twice.
    this.client = new SESv2Client({
      region,
      maxAttempts: 1,
      requestHandler: new NodeHttpHandler({ connectionTimeout: 3000, requestTimeout: 10000 }),
    });
  }

  rfcMessageId(providerMessageId: string): string {
    return sesRfcMessageId(providerMessageId, this.region);
  }

  async sendRaw(input: SendRawInput): Promise<SendOutcome> {
    try {
      const out = await this.client.send(
        new SendEmailCommand({
          FromEmailAddress: input.from,
          Destination: { ToAddresses: input.recipients },
          Content: { Raw: { Data: input.raw } },
          ...(this.configurationSet ? { ConfigurationSetName: this.configurationSet } : {}),
          ...(input.tags ? { EmailTags: Object.entries(input.tags).map(([Name, Value]) => ({ Name, Value })) } : {}),
        }),
      );
      if (!out.MessageId) return { kind: "unknown", message: "SES returned no message ID." };
      return { kind: "accepted", providerMessageId: out.MessageId };
    } catch (err) {
      return classifySesError(err);
    }
  }
}

/**
 * The Message-ID SES gives a sent message: `<{MessageId}@email.amazonses.com>` in us-east-1 (the form
 * in AWS's own samples) and `<{MessageId}@{region}.amazonses.com>` in other regions. The regional form
 * is not confirmed against live mail; inbound threading does not depend on it, because a reply to any
 * `*.amazonses.com` ID is also matched through the provider message ID.
 */
export function sesRfcMessageId(providerMessageId: string, region: string): string {
  return `<${providerMessageId}@${region === "us-east-1" ? "email" : region}.amazonses.com>`;
}
