import { randomUUID } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer/index.js";

export interface MailSpec {
  from: string;
  to: string;
  cc?: string;
  replyTo?: string;
  subject: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  text?: string;
  html?: string;
  /** Extra header fields, such as Auto-Submitted or List-Unsubscribe. */
  headers?: Record<string, string>;
  /** A text/calendar alternative part, as calendar platforms send an invitation. */
  icalEvent?: { method: string; content: string; filename?: string };
  attachments?: { filename: string; content: string | Buffer; contentType?: string; cid?: string; contentDisposition?: "attachment" | "inline" }[];
}

/** Builds synthetic inbound MIME. Use only fictional senders (example.org, example.com). */
export async function mail(spec: MailSpec): Promise<Buffer> {
  const composer = new MailComposer({
    from: spec.from,
    to: spec.to,
    cc: spec.cc,
    replyTo: spec.replyTo,
    subject: spec.subject,
    messageId: spec.messageId ?? `<${randomUUID()}@mail.example.org>`,
    inReplyTo: spec.inReplyTo,
    references: spec.references,
    text: spec.text ?? (spec.html ? undefined : "Hello from a synthetic sender."),
    html: spec.html,
    headers: spec.headers,
    icalEvent: spec.icalEvent,
    attachments: spec.attachments,
  });
  return new Promise((resolve, reject) => composer.compile().build((err, msg) => (err ? reject(err) : resolve(msg))));
}
