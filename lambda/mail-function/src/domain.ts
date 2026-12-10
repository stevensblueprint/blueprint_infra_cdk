import type {
  Address,
  PhotoContentType,
  Template,
  AttachmentMeta,
  AuditEntry,
  ConversationStatus,
  MessageFlag,
  Person,
  SendStatus,
} from "./api-types.js";
/** A signed-in member of the Mail access group, from claims the API's JWT authorizer verified. */
export interface Actor {
  sub: string;
  email: string;
  name: string;
}

export interface ConversationRecord {
  mailboxId: string;
  id: string;
  subject: string;
  participants: Address[];
  snippet: string;
  lastActivityAt: string;
  lastDirection: "inbound" | "outbound";
  lastOutboundAt?: string;
  messageCount: number;
  status: ConversationStatus;
  unread: boolean;
  version: number;
  flags: MessageFlag[];
  searchText: string;
  createdAt: string;
  /** Set while the conversation is in Trash (see `ConversationSummary.trashedAt`). */
  trashedAt?: string;
  /**
   * Set when the purge started deleting the conversation. From then on the row is an empty tombstone:
   * no content, in no view, and never written to again, so a reply to a purged conversation starts a
   * new one instead of bringing this one back.
   */
  purgedAt?: string;
  /** The purge finished: every other row and stored object of the conversation is gone. */
  purgeDone?: boolean;
}

export interface BlobRef {
  bucket: string;
  key: string;
}

export interface MessageRecord {
  mailboxId: string;
  conversationId: string;
  id: string;
  direction: "inbound" | "outbound";
  /** SES receipt message ID (inbound) or SES send message ID (outbound). */
  providerMessageId: string;
  rfcMessageId: string;
  inReplyTo?: string;
  references: string[];
  from: Address;
  replyTo: Address[];
  to: Address[];
  cc: Address[];
  subject: string;
  date: string;
  snippet: string;
  attachments: AttachmentMeta[];
  flags: MessageFlag[];
  /** Raw MIME (inbound: existing inbound bucket; outbound: app bucket). */
  raw: BlobRef;
  /** Parsed body JSON in the app bucket: { text, html?, remoteContentBlocked }. */
  body: BlobRef;
  sentBy?: Person;
  sendRequestKey?: string;
  sendStatus?: SendStatus;
  /** Inbound: hash of the parsed content, telling a redelivery from a different message reusing its Message-ID. */
  contentHash?: string;
}

export interface StoredBody {
  text: string;
  html?: string;
  remoteContentBlocked: boolean;
}

/** `internal`: failed before the provider was contacted, so nothing was sent. */
export type SendErrorCategory = "rejected" | "throttled" | "quota" | "unknown" | "invalid" | "internal";

/**
 * The outbound message as prepared before the provider call, minus what only the outcome decides.
 * Stored on the attempt so the message can be recorded by whichever path finishes the send: the api
 * call itself, or a later SES event when the api process died after the provider accepted it.
 */
export type SendDraft = Omit<MessageRecord, "providerMessageId" | "rfcMessageId" | "sendStatus"> & {
  /** The Message-ID header we set. */
  localRfcMessageId: string;
};

export interface SendAttemptRecord {
  requestKey: string;
  actorSub: string;
  actorName: string;
  mailboxId: string;
  conversationId: string;
  kind: "reply" | "compose";
  payloadHash: string;
  recipients: string[];
  status: SendStatus;
  providerMessageId?: string;
  messageId?: string;
  /** Written before the provider call; absent on attempts that failed before it. */
  draft?: SendDraft;
  error?: { category: SendErrorCategory; message: string };
  createdAt: string;
  updatedAt: string;
}

/** `OUTBOX#<messageId>`: finds the attempt of an outbound message from an SES event's tag or Message-ID. */
export interface OutboxPointer {
  messageId: string;
  actorSub: string;
  requestKey: string;
  mailboxId: string;
}

export interface AuditRecord extends AuditEntry {
  mailboxId: string;
  conversationId: string;
}

/** Envelope metadata copied from the SES receipt event; the only trusted source of recipients. */
export interface ReceiptEnvelope {
  sesMessageId: string;
  /** Envelope recipients from `receipt.recipients`, lowercased. */
  recipients: string[];
  timestamp: string;
  verdicts: {
    spam?: string;
    virus?: string;
    spf?: string;
    dkim?: string;
    dmarc?: string;
  };
  /** Set by the historical import. */
  backfill?: boolean;
}

export interface QuarantineRecord {
  sesMessageId: string;
  reason: "no_known_recipient" | "virus" | "unparseable" | "ambiguous_recipient";
  recipients: string[];
  at: string;
}

export interface SignatureRecord {
  sub: string;
  id: string;
  name: string;
  html: string;
  isDefault: boolean;
  updatedAt: string;
}

export type TemplateRecord = Template;

/** `PROFILES` / `PROFILE#<sub>`: one per member, written by the api on their first GET /api/me. */
export interface ProfileRecord {
  sub: string;
  /** Copied from the sign-in token and refreshed when it changes, so the team list can show it. */
  name: string;
  role?: string;
  /**
   * The confirmed photo: `photos/<sub>/<id>` in the app bucket, a server-made copy of upload `uploadId`
   * that no upload form can write.
   */
  photo?: { key: string; uploadId?: string; contentType: PhotoContentType; size: number; updatedAt: string };
  /** The last upload handed out and not confirmed yet; only this one can be confirmed. */
  pendingPhoto?: { id: string; contentType: PhotoContentType; issuedAt: string };
  onboardedAt?: string;
  /** Validated by ProfileUpdateSchema; returned only to the member themselves. */
  bookingLink?: string;
  createdAt: string;
  updatedAt: string;
  /** Optimistic concurrency: every write is conditional on the version it read. */
  version: number;
}
