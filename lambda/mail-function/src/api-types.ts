// Wire contract shared by the HTTP API and the web inbox. Types only: no runtime imports.

export type Provider = "ses" | "gmail" | "graph";

/** `active`: ingesting and sending. Other states must never render as an empty working inbox. */
export type MailboxStatus = "active" | "not_connected" | "reconnect_required" | "unavailable";

export interface MailboxSummary {
  id: string;
  provider: Provider;
  address: string;
  displayName: string;
  status: MailboxStatus;
  /** Human explanation for a non-active status, e.g. "Waiting for Stevens IT approval". */
  statusDetail?: string;
  canSend: boolean;
}

export interface Me {
  sub: string;
  email: string;
  name: string;
  mailboxes: MailboxSummary[];
  /** The caller's own profile. Created on the first GET /api/me. */
  profile: Profile;
  /**
   * The organisation in the From name of mail sent from Blueprint Mail (MAIL_SENDER_ORGANIZATION,
   * default "Stevens Blueprint"), as in `"Rosa Diaz (Stevens Blueprint)" <hello@sitblueprint.com>`.
   */
  senderOrganization: string;
}

/**
 * A member's profile, shown next to the mail they send. Every member has one once they have signed
 * in. Treat `name` and `role` as plain text: render them as text, never as HTML.
 */
export interface Profile {
  sub: string;
  /** From the sign-in token (given and family name); not editable in Mail. */
  name: string;
  /** e.g. "VP of Outreach": 1 to 60 characters, single line. Absent until the member sets one. */
  role?: string;
  /**
   * Link to the member's photo, valid for about an hour (it can stop working earlier); load the profile
   * or team again for a fresh one. Absent: show initials.
   */
  photoUrl?: string;
  /** When the member finished or skipped the first sign-in card. Absent: show the card. */
  onboardedAt?: string;
  /**
   * The member's own booking page, used to fill `[link]` in booking templates. Only in the caller's
   * own profile (`Me.profile` and PUT /api/me/profile), never in the team list. Always an absolute
   * https URL without a user name or password; still show it as text or as an ordinary link.
   */
  bookingLink?: string;
}

/** PUT /api/me/profile. Send at least one field. */
export interface ProfileUpdate {
  /** Trimmed; control characters are removed. null removes the role; omit it to keep the current one. */
  role?: string | null;
  /** true marks the first sign-in card as done, whether it was finished or skipped. It stays done. */
  onboarded?: true;
  /**
   * Trimmed, then it must be an absolute https:// URL of up to 300 characters, with no user name or
   * password and no spaces or control characters. null removes it; omit it to keep the current one.
   */
  bookingLink?: string | null;
}

/** The only photo types accepted. SVG and every other type are refused. */
export type PhotoContentType = "image/png" | "image/jpeg" | "image/webp";

/** POST /api/me/photo/upload: the file the browser is about to upload. */
export interface PhotoUploadRequest {
  contentType: PhotoContentType;
  /** In bytes, 1 to 1,048,576 (1 MB). */
  size: number;
}

/**
 * Where the browser uploads the photo itself: a `multipart/form-data` POST to `url` holding every entry
 * of `fields` as form fields, then the file as the last field, named `file`. Send no other fields. The
 * storage service refuses a file over `maxBytes` or with a Content-Type other than the one requested,
 * and the form stops working at `expiresAt` (5 minutes). Then call POST /api/me/photo/confirm with
 * `uploadId`; until then the photo is not used. Requesting another upload replaces this one.
 */
export interface PhotoUploadTicket {
  uploadId: string;
  url: string;
  fields: Record<string, string>;
  maxBytes: number;
  expiresAt: string;
}

/** POST /api/me/photo/confirm. */
export interface PhotoConfirmRequest {
  uploadId: string;
}

/** GET /api/team: every member with a profile, for avatars. Match outbound messages by `sentBy.sub`. */
export interface TeamMember {
  sub: string;
  name: string;
  role?: string;
  /** Same rules as `Profile.photoUrl`. Absent: show initials. */
  photoUrl?: string;
}

export type ConversationStatus = "needs_response" | "waiting" | "resolved";

/** `sub` is the member's Cognito sub (matches `TeamMember.sub`), or "system" for Blueprint Mail itself. */
export interface Person {
  sub: string;
  name: string;
}

export interface Address {
  address: string;
  name?: string;
}

export interface ConversationSummary {
  mailboxId: string;
  id: string;
  subject: string;
  /** External correspondents (never the mailbox itself). */
  participants: Address[];
  snippet: string;
  lastActivityAt: string;
  lastDirection: "inbound" | "outbound";
  messageCount: number;
  status: ConversationStatus;
  unread: boolean;
  /** Optimistic concurrency token; send it back on state changes. */
  version: number;
  flags: MessageFlag[];
  /**
   * When a member moved it to Trash. Absent for a conversation in the inbox. A trashed conversation
   * shows only in the Trash view, comes back on restore or on new inbound mail, and is deleted for
   * good 30 days after this time.
   */
  trashedAt?: string;
}

/** spam: SES spam verdict failed. auth_failed: DMARC failed or neither SPF nor DKIM passed. */
export type MessageFlag = "spam" | "auth_failed";

export interface AttachmentMeta {
  index: number;
  filename: string;
  contentType: string;
  size: number;
  inline: boolean;
}

/**
 * `delayed`: SES accepted the message and the recipient's server deferred it; SES keeps trying, and
 * `delivered` or `bounced` replaces it. Every status other than pending, failed and unknown means the
 * message left Blueprint Mail.
 */
export type SendStatus = "pending" | "accepted" | "delayed" | "delivered" | "bounced" | "complained" | "rejected" | "failed" | "unknown";

export interface MessageView {
  id: string;
  direction: "inbound" | "outbound";
  from: Address;
  replyTo: Address[];
  to: Address[];
  cc: Address[];
  subject: string;
  date: string;
  /**
   * A one-line preview of the message's own words, made as the conversation list's `snippet` is:
   * without quoted history or reply attributions, whitespace collapsed, at most 200 characters.
   */
  snippet: string;
  text: string;
  /** Sanitized HTML with remote resources removed; render inside a sandboxed iframe only. */
  html?: string;
  /** True when remote images/resources were stripped from `html`. */
  remoteContentBlocked: boolean;
  attachments: AttachmentMeta[];
  flags: MessageFlag[];
  /** Outbound only. */
  sentBy?: Person;
  sendStatus?: SendStatus;
  /**
   * The message was too large to return whole: `html` is left out and `text` is cut. Offer the full
   * message with GET .../messages/{id}/original (a download of the original email).
   */
  truncated?: true;
}

export interface ConversationDetail extends ConversationSummary {
  /**
   * Oldest first. The newest messages that fit one response (about 5 MB); every message when
   * `olderMessagesCursor` is absent. `messageCount` is always the conversation's total.
   */
  messages: MessageView[];
  /** Present when older messages were left out: load them with GET .../messages?before=<this>. */
  olderMessagesCursor?: string;
  /** Default recipients for a reply to the latest inbound message: its Reply-To, else From. */
  replyDefaults: { to: Address[]; cc: Address[]; subject: string; from: Address };
  /** Oldest first; the newest 200 entries. */
  history: AuditEntry[];
}

/** GET .../conversations/{conversationId}/messages?before=<cursor>: the next older messages. */
export interface MessagePage {
  /** Oldest first, all older than the messages already shown. */
  messages: MessageView[];
  /** Present while still older messages remain. */
  olderMessagesCursor?: string;
}

export interface AuditEntry {
  at: string;
  actor: Person | { sub: "system"; name: string };
  action: "ingested" | "replied" | "composed" | "status_changed" | "send_failed" | "send_unknown" | "trashed" | "restored";
  detail?: string;
}

/** Every view but "trash" leaves trashed conversations out; "trash" shows only them. */
export type ConversationView = "all" | "unread" | "needs_response" | "sent" | "resolved" | "trash";

export interface ListConversationsQuery {
  /** Omit for all mailboxes. */
  mailboxId?: string;
  view?: ConversationView;
  q?: string;
  cursor?: string;
  limit?: number;
}

export interface ListConversationsResponse {
  conversations: ConversationSummary[];
  nextCursor?: string;
}

export interface OutgoingAttachment {
  filename: string;
  contentType: string;
  /** Base64. Total decoded size limit: 4 MB. */
  contentBase64: string;
}

export interface ReplyRequest {
  /**
   * Client-generated UUID, reused for retries of the same send. Letter case does not matter: the key
   * is stored, and returned in `SendAttemptView`, in lowercase.
   */
  requestKey: string;
  to: Address[];
  cc: Address[];
  /**
   * Rich text from the editor, signature included. The server keeps only allowed formatting
   * (paragraphs, headings, bold/italic/underline/strike, links, lists, quotes, colours, images
   * from https or data URLs) and derives the plain-text part from it.
   */
  html: string;
  /**
   * Replies only: add the message being answered below the reply, introduced by
   * "On <date>, <sender> wrote:", the way most mail clients do. Ignored when composing.
   */
  quotePrevious?: boolean;
  attachments?: OutgoingAttachment[];
  /**
   * Replies only, optional: the `id` of the newest message the sender was shown
   * (`ConversationDetail.messages`). If the conversation now has a newer message (an inbound one, or
   * another member's reply), nothing is sent and the API answers 409 `conflict` with `current` set to
   * the conversation; load it again to show who wrote and when. To send anyway, repeat the request
   * without this field (the same `requestKey` works: a refused reply claims nothing). Omit it to skip
   * the check. It is checked just before sending, so two replies sent at the same moment can both go out.
   */
  expectedLatestMessageId?: string;
}

export interface ComposeRequest extends ReplyRequest {
  mailboxId: string;
  subject: string;
}

export interface SendAttemptView {
  requestKey: string;
  status: SendStatus;
  mailboxId: string;
  conversationId: string;
  createdAt: string;
  updatedAt: string;
  /** Present for failed/rejected/unknown. Safe to show users. */
  error?: { category: "rejected" | "throttled" | "quota" | "unknown" | "invalid" | "internal"; message: string };
}

export interface SendResponse {
  attempt: SendAttemptView;
  conversation: ConversationSummary;
}

export interface StatusRequest {
  expectedVersion: number;
  status: "needs_response" | "waiting" | "resolved";
}

/** Body of POST .../trash and POST .../restore. */
export interface TrashRequest {
  expectedVersion: number;
}

export interface AttachmentLinkResponse {
  url: string;
  expiresAt: string;
}

/** Where the Discord "Open email" button leads: `/m/{mailboxId}/ses/{sesMessageId}` resolves to this. */
export interface SesMessageLocation {
  mailboxId: string;
  conversationId: string;
}

/** A member's own signature. At most one is the default; the composer inserts it automatically. */
export interface Signature {
  id: string;
  name: string;
  /** Same formatting rules as a message body. */
  html: string;
  isDefault: boolean;
  updatedAt: string;
}

export interface SignatureInput {
  name: string;
  html: string;
  isDefault?: boolean;
}

/** A team-wide template; anyone can create, edit or delete one. */
export interface Template {
  id: string;
  name: string;
  /** Used as the subject when composing a new email; ignored for replies. */
  subject?: string;
  html: string;
  createdBy: Person;
  updatedBy: Person;
  updatedAt: string;
  /** Send back on update or delete; a mismatch returns 409 with the latest version. */
  version: number;
  /**
   * One of the starter templates Blueprint Mail adds once per deployment, not yet edited. Saving it
   * drops the flag; a deleted starter template is not added again.
   */
  starter?: true;
}

export interface TemplateInput {
  name: string;
  subject?: string;
  html: string;
  /** Required on update and delete. */
  expectedVersion?: number;
}

/** Every non-2xx response body. */
export interface ApiError {
  error: {
    code:
      | "unauthenticated"
      | "forbidden"
      | "not_found"
      | "conflict"
      | "invalid"
      | "send_in_progress"
      | "quota_exceeded"
      | "mailbox_unavailable"
      | "internal";
    message: string;
    /** For `conflict`: the current server state so the UI can show who changed what. */
    current?: ConversationSummary | Template;
  };
}

/*
HTTP routes (all under /api, Cognito JWT bearer auth, JSON):
  GET  /api/me                                                   -> Me (creates the caller's profile on first use)
  PUT  /api/me/profile                                           ProfileUpdate -> Profile
  POST /api/me/photo/upload                                      PhotoUploadRequest -> PhotoUploadTicket
  POST /api/me/photo/confirm                                     PhotoConfirmRequest -> Profile (422 if the file is not a PNG, JPEG or WebP of at most 1 MB; the file is then deleted)
  DELETE /api/me/photo                                           -> Profile
  GET  /api/team                                                 -> TeamMember[] (by name)
  GET  /api/conversations?mailboxId&view&q&cursor&limit          -> ListConversationsResponse
  GET  /api/mailboxes/{mailboxId}/conversations/{conversationId} -> ConversationDetail (marks read unless a newer message arrived meanwhile)
  POST /api/mailboxes/{mailboxId}/conversations/{conversationId}/reply   ReplyRequest   -> SendResponse
  POST /api/compose                                              ComposeRequest -> SendResponse
  POST /api/mailboxes/{mailboxId}/conversations/{conversationId}/status   StatusRequest  -> ConversationSummary
  POST /api/mailboxes/{mailboxId}/conversations/{conversationId}/trash    TrashRequest   -> ConversationSummary (moves it to Trash)
  POST /api/mailboxes/{mailboxId}/conversations/{conversationId}/restore  TrashRequest   -> ConversationSummary (back to the inbox)
  GET  /api/mailboxes/{mailboxId}/conversations/{conversationId}/messages?before=<cursor>  -> MessagePage (older messages)
  GET  /api/mailboxes/{mailboxId}/conversations/{conversationId}/messages/{messageId}      -> MessageView
  GET  /api/mailboxes/{mailboxId}/conversations/{conversationId}/messages/{messageId}/original -> AttachmentLinkResponse (download of the original email, message.eml; 403 on spam)
  GET  /api/mailboxes/{mailboxId}/conversations/{conversationId}/messages/{messageId}/attachments/{index} -> AttachmentLinkResponse
  GET  /api/send-attempts/{requestKey}                           -> SendAttemptView
  GET  /api/mailboxes/{mailboxId}/ses/{sesMessageId}              -> SesMessageLocation (404 until the email has been processed)
  GET  /api/signatures                                           -> Signature[] (the caller's own)
  POST /api/signatures                                           SignatureInput -> Signature
  PUT  /api/signatures/{id}                                      SignatureInput -> Signature
  DELETE /api/signatures/{id}                                    -> { deleted: true }
  GET  /api/templates                                            -> Template[] (team-wide, by name; the first call adds the starter templates)
  POST /api/templates                                            TemplateInput -> Template
  PUT  /api/templates/{id}                                       TemplateInput (with expectedVersion) -> Template
  DELETE /api/templates/{id}?expectedVersion=N                   -> { deleted: true }
Every member of the Mail access group can use every mailbox.
Status codes: 401 unauthenticated, 403 forbidden (signed in but not in the Mail access group, or attachments on spam), 404 not_found, 409 conflict/send_in_progress, 422 invalid, 429 quota_exceeded, 503 mailbox_unavailable.
A repeated send with the same requestKey and same payload returns the original attempt (200) and never sends twice;
the same key with a different payload returns 409 conflict.
*/
