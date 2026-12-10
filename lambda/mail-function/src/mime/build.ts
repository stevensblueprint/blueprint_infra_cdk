import { randomUUID } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import type { Address } from "../api-types.js";

export interface OutgoingMime {
  from: Address;
  to: Address[];
  cc: Address[];
  subject: string;
  text: string;
  /** Sanitized HTML alternative; embedded data-URL images are sent as inline (cid) attachments. */
  html?: string;
  inReplyTo?: string;
  references: string[];
  attachments: { filename: string; contentType: string; content: Buffer }[];
  /** Our Message-ID; SES may replace it, so the provider-assigned ID is stored as well. */
  messageId: string;
}

/** Our Message-ID for an outbound message: its message ID at the mailbox's domain. */
export function newMessageId(messageId: string, domain: string): string {
  return `<${messageId}@${domain}>`;
}

export function replySubject(subject: string): string {
  const s = subject.trim();
  return /^re\s*:/i.test(s) ? s : `Re: ${s || "(no subject)"}`;
}

/** RFC 5322 §3.6.4: parent's References followed by the parent's Message-ID. Keeps the first and the most recent IDs. */
export function replyReferences(parentReferences: string[], parentMessageId: string | undefined): string[] {
  const all = [...parentReferences, ...(parentMessageId ? [parentMessageId] : [])];
  const unique = all.filter((id, i) => all.indexOf(id) === i);
  if (unique.length <= 20) return unique;
  return [unique[0]!, ...unique.slice(-19)];
}

const fmt = (a: Address) => (a.name ? { name: a.name, address: a.address } : a.address);

/**
 * Many mail clients do not show `data:` images, so each one becomes a related part referenced by
 * `cid:`. The HTML has already been sanitized, so `src` values are double-quoted.
 */
export function inlineDataImages(html: string): { html: string; images: { cid: string; contentType: string; content: Buffer; contentDisposition: "inline"; filename: string }[] } {
  const images: { cid: string; contentType: string; content: Buffer; contentDisposition: "inline"; filename: string }[] = [];
  const out = html.replace(/src="data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)"/gi, (_m, type: string, data: string) => {
    const cid = `${randomUUID()}@blueprint-mail`;
    const contentType = type.toLowerCase() === "image/jpg" ? "image/jpeg" : type.toLowerCase();
    images.push({ cid, contentType, content: Buffer.from(data, "base64"), contentDisposition: "inline", filename: `image-${images.length + 1}.${contentType.split("/")[1]}` });
    return `src="cid:${cid}"`;
  });
  return { html: out, images };
}

/** SES API v2 refuses a `FromEmailAddress` longer than this. */
export const MAX_FROM_EMAIL_ADDRESS = 320;

/**
 * The From header of a built message, unfolded, as in `"Rosa Diaz (Stevens Blueprint)" <hello@x.org>`.
 * SES (API v2) replaces a raw message's From header with the request's `FromEmailAddress`, so the
 * request must carry this whole value, display name included, or recipients see the bare address.
 */
export function fromHeader(raw: Buffer): string | undefined {
  const text = raw.toString("latin1");
  const blank = /\r?\n\r?\n/.exec(text);
  const head = (blank ? text.slice(0, blank.index) : text).replace(/\r?\n(?=[ \t])/g, "");
  const line = head.split(/\r?\n/).find((l) => /^from:/i.test(l));
  return line?.slice(5).trim() || undefined;
}

/**
 * The `FromEmailAddress` for a built message: its From header, or the bare address when the header
 * is missing or too long for SES (a long non-ASCII name grows several times once encoded). The
 * message keeps its own From header either way; only what SES puts in the delivered copy differs.
 */
export function sesFromAddress(raw: Buffer, address: string): string {
  const from = fromHeader(raw);
  return from && Buffer.byteLength(from) <= MAX_FROM_EMAIL_ADDRESS ? from : address;
}

export async function buildMime(m: OutgoingMime): Promise<Buffer> {
  const inline = m.html ? inlineDataImages(m.html) : undefined;
  const composer = new MailComposer({
    from: fmt(m.from),
    to: m.to.map(fmt),
    cc: m.cc.length ? m.cc.map(fmt) : undefined,
    subject: m.subject,
    text: m.text,
    ...(inline ? { html: inline.html } : {}),
    messageId: m.messageId,
    inReplyTo: m.inReplyTo,
    references: m.references.length ? m.references.join(" ") : undefined,
    attachments: [
      ...m.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.content })),
      ...(inline?.images ?? []),
    ],
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return await new Promise<Buffer>((resolve, reject) => {
    composer.compile().build((err, message) => (err ? reject(err) : resolve(message)));
  });
}
