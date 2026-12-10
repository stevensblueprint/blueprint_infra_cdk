import { createHash, randomBytes } from "node:crypto";
import type {
  Address,
  AttachmentLinkResponse,
  AuditEntry,
  ConversationDetail,
  ConversationSummary,
  ListConversationsResponse,
  MailboxSummary,
  Me,
  MessageFlag,
  MessagePage,
  MessageView,
  PhotoUploadTicket,
  Profile,
  SendAttemptView,
  SendResponse,
  SesMessageLocation,
  SendStatus,
  Signature,
  TeamMember,
  Template,
} from "./api-types.js";
import type { BlobStore } from "./blobs.js";
import type { AppConfig, MailboxConfig } from "./config.js";
import type {
  Actor,
  AuditRecord,
  ConversationRecord,
  MessageRecord,
  ProfileRecord,
  ReceiptEnvelope,
  SendAttemptRecord,
  SendDraft,
  SignatureRecord,
  StoredBody,
} from "./domain.js";
import { AppError, invalid, notFound } from "./errors.js";
import { errorInfo, logger } from "./log.js";
import { ID_PATTERN, newId, REQUEST_KEY_PATTERN, SES_MESSAGE_ID } from "./ids.js";
import { buildMime, newMessageId, replyReferences, replySubject, sesFromAddress } from "./mime/build.js";
import { composeBody, isBlank, MAX_COMPOSED_HTML } from "./mime/compose.js";
import { excerptOf, extractAttachment, listAttachments, parseRaw, safeFilename, sanitizeEmailHtml, snippetOf, type ParsedMessage } from "./mime/parse.js";
import { PHOTO_MAX_BYTES, photoKey, plainLine, SNIFF_BYTES, sniffPhotoType } from "./photos.js";
import type {
  ComposeInput,
  ListQuery,
  PhotoUploadInput,
  ProfileUpdateInput,
  ReplyInput,
  SesEventDetail,
  SignatureFields,
  StatusInput,
  TemplateFields,
  TemplateUpdate,
  TrashInput,
} from "./schemas.js";
import { STARTER_TEMPLATES } from "./starter-templates.js";
import {
  activityIndex,
  activityKey,
  attemptPut,
  auditPut,
  ConditionFailed,
  conversationPut,
  ingestMarkerPut,
  messagePut,
  outboxPut,
  providerIndexPut,
  rfcIndexPut,
  signaturePut,
  signatureVersionPut,
  starterTemplatesMarkerPut,
  templatePut,
  type ActivityPartition,
  type MailStore,
  type ProviderMessageIndex,
} from "./store.js";
import { senderName } from "./sender.js";
import { SEND_TAG, type MailTransport } from "./transport.js";

const MAX_RECIPIENTS = 20;
const MAX_TEXT = 100_000;
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
const MAX_PARTICIPANTS = 10;
/** Referenced Message-IDs remembered (written as index rows) per inbound message: the parent and the most recent ancestors. */
const MAX_REFERENCE_ROWS = 10;
/** A pending attempt older than this lost its process (e.g. Lambda timeout) and is reported as unknown. */
const PENDING_STALE_MS = 2 * 60 * 1000;
/** The provider took the message (later events may still report a bounce or complaint). */
const SENT_STATUSES = new Set<SendStatus | undefined>(["accepted", "delayed", "delivered", "bounced", "complained"]);
const UNKNOWN_SEND = "No confirmation from SES. The message may or may not have been sent.";
/** Conversations a list request may examine before it returns a short page with a cursor. */
const LIST_SCAN_BUDGET = 2000;
const LIST_READ_PAGE = 100;
/** Days a conversation stays in Trash before `purgeTrash` deletes it. */
export const TRASH_RETENTION_DAYS = 30;

/**
 * A send attempt's next `updatedAt`, always later than `previous`: writes conditional on the copy they
 * read (`attemptPut` with `readAt`) must see any write in between, even one in the same millisecond.
 */
function laterThan(previous: string, now: Date): string {
  return new Date(Math.max(now.getTime(), Date.parse(previous) + 1)).toISOString();
}

/** A write to a conversation the purge has started deleting (see `ConversationRecord.purgedAt`). */
class ConversationGone extends Error {}

/** The conversation, unless it is missing or purged: a purged one reads as not found everywhere. */
const live = (c: ConversationRecord | undefined) => (c && !c.purgedAt ? c : undefined);

/** What is left of a purged conversation: its IDs and dates, none of its content. */
function tombstoneOf(c: ConversationRecord, purgedAt: string): ConversationRecord {
  return {
    mailboxId: c.mailboxId,
    id: c.id,
    subject: "",
    participants: [],
    snippet: "",
    lastActivityAt: c.lastActivityAt,
    lastDirection: c.lastDirection,
    messageCount: 0,
    status: c.status,
    unread: false,
    version: c.version + 1,
    flags: [],
    searchText: "",
    createdAt: c.createdAt,
    purgedAt,
  };
}

function encodeListCursor(partition: string, before: string): string {
  return Buffer.from(JSON.stringify({ p: partition, b: before })).toString("base64url");
}

/** The sort key to continue below; the cursor must come from a list of the same partition. */
function decodeListCursor(raw: string | undefined, partition: string): string | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalid("Invalid cursor");
  }
  const c = parsed as { p?: unknown; b?: unknown } | null;
  if (typeof c !== "object" || c === null || Array.isArray(c) || Object.keys(c).length !== 2) throw invalid("Invalid cursor");
  if (c.p !== partition || typeof c.b !== "string" || c.b.length === 0 || c.b.length > 300) throw invalid("Invalid cursor");
  return c.b;
}

/**
 * Conversation responses stay under Lambda's 6 MB response limit. Sizes are measured as the handler's
 * proxy result carries them: the JSON body, encoded again as a string.
 */
const DETAIL_BUDGET = 5_000_000;
/** Any one message in a response; a larger one is cut (`truncated`) and its original is downloadable. */
const MESSAGE_BUDGET = 1_000_000;
/** Messages in one conversation response or page; older ones come with a cursor. */
const MAX_PAGE_MESSAGES = 50;
/** Message bodies read from storage at the same time while a page is built. */
const BODY_READS_AT_ONCE = 8;
/** History entries a conversation response holds: the newest. */
const MAX_HISTORY = 200;

const encodedSize = (value: unknown) => Buffer.byteLength(JSON.stringify(JSON.stringify(value)));

const messageSortKey = (m: Pick<MessageRecord, "date" | "id">) => `${m.date}#${m.id}`;
const byMessageOrder = (a: MessageRecord, b: MessageRecord) => {
  const x = messageSortKey(a);
  const y = messageSortKey(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

function encodeMessageCursor(conversationId: string, before: string): string {
  return Buffer.from(JSON.stringify({ c: conversationId, b: before })).toString("base64url");
}

/** The message sort key to continue below; the cursor must come from the same conversation. */
function decodeMessageCursor(raw: string, conversationId: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalid("Invalid cursor");
  }
  const c = parsed as { c?: unknown; b?: unknown } | null;
  if (typeof c !== "object" || c === null || Array.isArray(c) || Object.keys(c).length !== 2) throw invalid("Invalid cursor");
  if (c.c !== conversationId || typeof c.b !== "string" || c.b.length === 0 || c.b.length > 100) throw invalid("Invalid cursor");
  return c.b;
}

/**
 * `view` within `budget` bytes: unchanged when it fits; else without its HTML, then with its text cut
 * at a character boundary, and marked `truncated`.
 */
function fitMessage(view: MessageView, budget: number): MessageView {
  if (encodedSize(view) <= budget) return view;
  const { html: _html, ...rest } = view;
  const plain: MessageView = { ...rest, truncated: true };
  if (encodedSize(plain) <= budget) return plain;
  const room = budget - encodedSize({ ...plain, text: "" });
  if (room <= 0) return { ...plain, text: "" };
  let text = plain.text;
  while (text.length > 0 && encodedSize(text) > room) {
    let cut = Math.floor((text.length * room) / encodedSize(text) * 0.98);
    if (cut >= text.length) cut = text.length - 1;
    // Never split a surrogate pair.
    if (cut > 0 && /[\uD800-\uDBFF]/.test(text[cut - 1]!)) cut--;
    text = text.slice(0, Math.max(cut, 0));
  }
  return { ...plain, text };
}

export interface ServiceDeps {
  config: AppConfig;
  store: MailStore;
  blobs: BlobStore;
  transport: MailTransport;
  now?: () => Date;
}

type Mutation = (c: ConversationRecord) => ConversationRecord;

export class MailService {
  private readonly now: () => Date;
  /** Set once this instance has seen the starter templates marker; it never goes away. */
  private startersSeeded = false;
  constructor(private readonly d: ServiceDeps) {
    this.now = d.now ?? (() => new Date());
  }

  // Mailboxes
  // Every member of the Mail access group can use every mailbox.

  mailboxFor(mailboxId: string): MailboxConfig {
    const m = this.d.config.mailboxes.find((x) => x.id === mailboxId);
    if (!m) throw notFound();
    return m;
  }

  private mailboxStatus(m: MailboxConfig): Pick<MailboxSummary, "status" | "statusDetail" | "canSend"> {
    if (m.provider === "ses") return { status: "active", canSend: true };
    // shortcut: Gmail and Graph adapters are not connected yet; upgrade when provider access is approved.
    return {
      status: m.provider === "graph" ? "unavailable" : "not_connected",
      statusDetail: m.statusDetail ?? (m.provider === "gmail" ? "Waiting for Google authorization." : "Waiting for Stevens IT approval."),
      canSend: false,
    };
  }

  /** The caller, every mailbox, and their profile (created on first use). */
  async me(actor: Actor): Promise<Me> {
    const profile = await this.ensureProfile(actor);
    return {
      sub: actor.sub,
      email: actor.email,
      name: actor.name,
      mailboxes: this.d.config.mailboxes.map((m) => ({
        id: m.id,
        provider: m.provider,
        address: m.address,
        displayName: m.displayName,
        ...this.mailboxStatus(m),
      })),
      profile: await this.profileView(profile),
      senderOrganization: this.d.config.senderOrganization,
    };
  }

  // Profiles and photos
  // A profile is keyed by the caller's sub from the verified token; no route takes another member's sub,
  // so a member can only ever change their own profile and their own photos/<sub>/ objects.

  /** The caller's profile, created on first use; the name follows the sign-in token. */
  private async ensureProfile(actor: Actor): Promise<ProfileRecord> {
    const name = plainLine(actor.name).slice(0, MAX_PROFILE_NAME) || actor.sub;
    for (let attempt = 0; attempt < PROFILE_WRITE_ATTEMPTS; attempt++) {
      const current = await this.d.store.getProfile(actor.sub);
      if (current?.name === name) return current;
      const at = this.now().toISOString();
      const next: ProfileRecord = current
        ? { ...current, name, updatedAt: at, version: current.version + 1 }
        : { sub: actor.sub, name, createdAt: at, updatedAt: at, version: 1 };
      if (await this.d.store.putProfile(next, current?.version ?? 0)) return next;
    }
    throw new AppError("internal", "Your profile is changing too quickly. Try again.");
  }

  /**
   * Read-modify-write of the caller's profile, retried when another request wrote it first. `change`
   * returns undefined for "nothing to do". Returns the profile before and after.
   */
  private async changeProfile(actor: Actor, change: (p: ProfileRecord) => ProfileRecord | undefined): Promise<{ before: ProfileRecord; after: ProfileRecord }> {
    for (let attempt = 0; attempt < PROFILE_WRITE_ATTEMPTS; attempt++) {
      const current = await this.ensureProfile(actor);
      const changed = change(current);
      if (!changed) return { before: current, after: current };
      const next: ProfileRecord = { ...changed, updatedAt: this.now().toISOString(), version: current.version + 1 };
      if (await this.d.store.putProfile(next, current.version)) return { before: current, after: next };
    }
    throw new AppError("internal", "Your profile is changing too quickly. Try again.");
  }

  private async photoLink(photo: ProfileRecord["photo"]): Promise<string | undefined> {
    if (!photo) return undefined;
    return this.d.blobs.inlineUrl({ bucket: this.d.config.appBucket, key: photo.key }, photo.contentType, PHOTO_LINK_TTL);
  }

  private async profileView(p: ProfileRecord): Promise<Profile> {
    const photoUrl = await this.photoLink(p.photo);
    return {
      sub: p.sub,
      name: p.name,
      ...(p.role ? { role: p.role } : {}),
      ...(photoUrl ? { photoUrl } : {}),
      ...(p.onboardedAt ? { onboardedAt: p.onboardedAt } : {}),
      ...(p.bookingLink ? { bookingLink: p.bookingLink } : {}),
    };
  }

  async updateProfile(actor: Actor, input: ProfileUpdateInput): Promise<Profile> {
    const { after } = await this.changeProfile(actor, (p) => {
      const role = input.role === undefined ? p.role : input.role ?? undefined;
      const onboardedAt = p.onboardedAt ?? (input.onboarded ? this.now().toISOString() : undefined);
      const bookingLink = input.bookingLink === undefined ? p.bookingLink : input.bookingLink ?? undefined;
      if (role === p.role && onboardedAt === p.onboardedAt && bookingLink === p.bookingLink) return undefined;
      return { ...p, role, onboardedAt, bookingLink };
    });
    return this.profileView(after);
  }

  /** Every member who has signed in, by name. Photos are short-lived links. */
  async team(): Promise<TeamMember[]> {
    const profiles = (await this.d.store.listProfiles()).sort((a, b) => a.name.localeCompare(b.name));
    return Promise.all(
      profiles.map(async (p): Promise<TeamMember> => {
        const photoUrl = await this.photoLink(p.photo);
        return { sub: p.sub, name: p.name, ...(p.role ? { role: p.role } : {}), ...(photoUrl ? { photoUrl } : {}) };
      }),
    );
  }

  private photoRef(actor: Actor, uploadId: string) {
    const key = photoKey(actor.sub, uploadId);
    if (!key) throw new AppError("forbidden", "Your account can't store a photo.");
    return { bucket: this.d.config.appBucket, key };
  }

  /** Best effort: a photo object no profile points to any more. A failure leaves an unused object behind. */
  private async discardPhoto(key: string): Promise<void> {
    await this.d.blobs.delete({ bucket: this.d.config.appBucket, key }).catch((err: unknown) => logger.error("photo object delete failed", { error: errorInfo(err) }));
  }

  /**
   * A form for uploading straight to storage, which enforces the type and the 1 MB limit. The key is
   * built here from the caller's sub and a random id. Only the newest form can be confirmed; the object
   * of an earlier, unconfirmed one is deleted.
   */
  async photoUpload(actor: Actor, input: PhotoUploadInput): Promise<PhotoUploadTicket> {
    const uploadId = randomBytes(16).toString("hex");
    const ref = this.photoRef(actor, uploadId);
    const issuedAt = this.now();
    const { before } = await this.changeProfile(actor, (p) => ({ ...p, pendingPhoto: { id: uploadId, contentType: input.contentType, issuedAt: issuedAt.toISOString() } }));
    if (before.pendingPhoto) await this.discardPhoto(this.photoRef(actor, before.pendingPhoto.id).key);
    const form = await this.d.blobs.uploadForm(ref, { contentType: input.contentType, maxBytes: PHOTO_MAX_BYTES, ttlSeconds: PHOTO_UPLOAD_TTL });
    return { uploadId, ...form, maxBytes: PHOTO_MAX_BYTES, expiresAt: new Date(issuedAt.getTime() + PHOTO_UPLOAD_TTL * 1000).toISOString() };
  }

  /**
   * Checks the uploaded object before the profile uses it: it must exist, be 1 byte to 1 MB, carry the
   * Content-Type the form was issued for, and start with that format's signature (so an SVG, HTML or
   * other file labelled as an image is refused). The check runs on a copy under a new server-made key,
   * and the profile points at that copy: the upload form stays valid for minutes and could replace the
   * bytes at its own key after the check. The uploaded object is deleted either way, and a refused copy
   * too. Repeating a confirm that succeeded returns the profile again.
   */
  async confirmPhoto(actor: Actor, uploadId: string): Promise<Profile> {
    const upload = this.photoRef(actor, uploadId);
    const profile = await this.ensureProfile(actor);
    if (profile.photo?.uploadId === uploadId && profile.pendingPhoto?.id !== uploadId) return this.profileView(profile);
    const declared = profile.pendingPhoto?.id === uploadId ? profile.pendingPhoto.contentType : undefined;
    if (!declared) throw new AppError("not_found", "This upload expired or was replaced. Choose the photo again.");

    const ref = this.photoRef(actor, randomBytes(16).toString("hex"));
    if (!(await this.d.blobs.copy(upload, ref))) throw new AppError("not_found", "The photo hasn't finished uploading. Try again.");
    await this.discardPhoto(upload.key);
    const info = await this.d.blobs.head(ref);
    if (!info) throw new AppError("not_found", "The photo hasn't finished uploading. Try again.");
    let refusal: "size" | "declared_type" | "content" | undefined =
      info.size < 1 || info.size > PHOTO_MAX_BYTES ? "size" : info.contentType !== declared ? "declared_type" : undefined;
    let sniffed: string | undefined;
    if (!refusal) {
      const head = await this.d.blobs.readStart(ref, SNIFF_BYTES);
      sniffed = head ? sniffPhotoType(head) : undefined;
      if (sniffed !== declared) refusal = "content";
    }
    if (refusal) {
      await this.d.blobs.delete(ref);
      await this.changeProfile(actor, (p) => (p.pendingPhoto?.id === uploadId ? { ...p, pendingPhoto: undefined } : undefined));
      logger.warn("photo upload refused", { reason: refusal, declaredType: declared, sniffedType: sniffed ?? "none", size: info.size });
      throw invalid(refusal === "size" ? "Photos can be up to 1 MB." : "That file isn't a PNG, JPEG or WebP image. Choose another photo.");
    }

    const { before, after } = await this.changeProfile(actor, (p) =>
      p.pendingPhoto?.id === uploadId
        ? { ...p, pendingPhoto: undefined, photo: { key: ref.key, uploadId, contentType: declared, size: info.size, updatedAt: this.now().toISOString() } }
        : undefined,
    );
    // Another upload replaced this one while it was being checked.
    if (after.photo?.key !== ref.key) {
      await this.discardPhoto(ref.key);
      throw new AppError("not_found", "This upload was replaced by a newer one.");
    }
    if (before.photo && before.photo.key !== ref.key) await this.discardPhoto(before.photo.key);
    return this.profileView(after);
  }

  async removePhoto(actor: Actor): Promise<Profile> {
    const { before, after } = await this.changeProfile(actor, (p) => (p.photo ? { ...p, photo: undefined } : undefined));
    if (before.photo) await this.discardPhoto(before.photo.key);
    return this.profileView(after);
  }

  // Reading

  toSummary(c: ConversationRecord): ConversationSummary {
    return {
      mailboxId: c.mailboxId,
      id: c.id,
      subject: c.subject,
      participants: c.participants,
      snippet: c.snippet,
      lastActivityAt: c.lastActivityAt,
      lastDirection: c.lastDirection,
      messageCount: c.messageCount,
      status: c.status,
      unread: c.unread,
      version: c.version,
      flags: c.flags,
      ...(c.trashedAt ? { trashedAt: c.trashedAt } : {}),
    };
  }

  /**
   * One page of a conversation list, newest activity first. Each list is one partition of one index
   * (see store.ts): "All mailboxes" reads ALL or ALL#<status>, a single mailbox reads MB#<mailbox>.
   * The view and search filters that the partition does not already apply run here, reading on until
   * the page is full or LIST_SCAN_BUDGET conversations were examined; only then can a page come back
   * short (even empty) with a cursor, which continues where the scan stopped. The cursor is opaque:
   * base64url JSON naming the partition and the last examined sort key.
   */
  async listConversations(q: Partial<ListQuery>): Promise<ListConversationsResponse> {
    const limit = Math.min(Math.max(q.limit ?? 30, 1), 100);
    const view = q.view ?? "all";
    const mailbox = q.mailboxId ? this.mailboxFor(q.mailboxId) : undefined;
    const needle = q.q?.trim().toLowerCase().slice(0, 200);
    // Trash is its own partitions; every other view reads partitions that hold no trashed conversation.
    const partition: ActivityPartition =
      view === "trash"
        ? mailbox
          ? { kind: "mailboxTrash", mailboxId: mailbox.id }
          : { kind: "trash" }
        : mailbox
          ? { kind: "mailbox", mailboxId: mailbox.id }
          : view === "needs_response" || view === "resolved"
            ? { kind: "status", status: view }
            : { kind: "all" };
    const partitionId = activityIndex(partition).value;
    let before = decodeListCursor(q.cursor, partitionId);
    // Only SES mailboxes hold conversations so far.
    if (mailbox && mailbox.provider !== "ses") return { conversations: [] };

    const configured = new Set(this.d.config.mailboxes.map((m) => m.id));
    const inView = (c: ConversationRecord) => {
      switch (view) {
        case "all":
          return true;
        case "unread":
          return c.unread;
        case "needs_response":
          return c.status === "needs_response";
        case "sent":
          return Boolean(c.lastOutboundAt);
        case "resolved":
          return c.status === "resolved";
        case "trash":
          return true;
        default:
          return false;
      }
    };
    // shortcut: substring search scans the selected partition. Add a search index when common queries routinely exhaust the scan budget.
    const matches = (c: ConversationRecord) => configured.has(c.mailboxId) && (!needle || c.searchText.includes(needle)) && inView(c);
    // The partition alone is the view for "all" and for a status partition; anything else filters.
    const filtered = Boolean(needle) || !(view === "all" || view === "trash" || partition.kind === "status");

    const found: ConversationRecord[] = [];
    let examined = 0;
    for (;;) {
      // Unfiltered, one extra item tells whether anything follows the page.
      const page = await this.d.store.queryActivity(partition, before, filtered ? LIST_READ_PAGE : limit - found.length + 1);
      for (const c of page.items) {
        before = activityKey(c);
        examined++;
        if (matches(c)) found.push(c);
        if (found.length === limit) {
          const more = c !== page.items.at(-1) || !page.exhausted;
          return this.listPage(found, more ? encodeListCursor(partitionId, before) : undefined);
        }
      }
      if (page.exhausted) return this.listPage(found, undefined);
      if (examined >= LIST_SCAN_BUDGET) return this.listPage(found, before === undefined ? undefined : encodeListCursor(partitionId, before));
    }
  }

  private listPage(items: ConversationRecord[], nextCursor: string | undefined): ListConversationsResponse {
    return { conversations: items.map((c) => this.toSummary(c)), ...(nextCursor ? { nextCursor } : {}) };
  }

  private async load(mailboxId: string, conversationId: string) {
    const mailbox = this.mailboxFor(mailboxId);
    if (!ID_PATTERN.test(conversationId)) throw notFound();
    const found = await this.d.store.getConversationWithItems(mailboxId, conversationId);
    if (!found || found.conversation.purgedAt) throw notFound();
    return { mailbox, ...found };
  }

  /**
   * `actor` personalizes the reply From name ("Rosa Diaz (Stevens Blueprint)"). The response stays
   * under the Lambda response limit: it holds the newest messages that fit DETAIL_BUDGET (each cut to
   * MESSAGE_BUDGET, see `fitMessage`) and a cursor for the older ones (`messagePage`).
   */
  async getConversation(mailboxId: string, conversationId: string, actor?: Actor): Promise<ConversationDetail> {
    const { mailbox, conversation, messages, audit } = await this.load(mailboxId, conversationId);
    messages.sort(byMessageOrder);
    const base: Omit<ConversationDetail, "messages"> = {
      ...this.toSummary({ ...conversation, unread: false }),
      replyDefaults: this.replyDefaults(mailbox, conversation, messages, actor),
      history: audit
        .sort((a, b) => (a.at < b.at ? -1 : 1))
        .slice(-MAX_HISTORY)
        .map(({ mailboxId: _m, conversationId: _c, ...entry }) => entry),
    };
    const page = await this.pageOf(conversationId, messages, DETAIL_BUDGET - encodedSize(base));
    // Only what this response shows is marked read: a message stored since the read above changes
    // the version, and the conversation stays unread.
    if (conversation.unread) await this.d.store.markRead(mailboxId, conversationId, conversation.version);
    return { ...base, messages: page.messages, ...(page.olderMessagesCursor ? { olderMessagesCursor: page.olderMessagesCursor } : {}) };
  }

  /** Messages older than `before` (a cursor from the conversation or an earlier page), newest that fit. */
  async messagePage(mailboxId: string, conversationId: string, before: string): Promise<MessagePage> {
    const { messages } = await this.load(mailboxId, conversationId);
    const cut = decodeMessageCursor(before, conversationId);
    const older = messages.filter((m) => messageSortKey(m) < cut).sort(byMessageOrder);
    return this.pageOf(conversationId, older, DETAIL_BUDGET);
  }

  /** One message, cut to MESSAGE_BUDGET like every message in a conversation response. */
  async message(mailboxId: string, conversationId: string, messageId: string): Promise<MessageView> {
    const { messages } = await this.load(mailboxId, conversationId);
    const m = messages.find((x) => x.id === messageId);
    if (!m) throw notFound();
    return fitMessage(await this.messageView(m), MESSAGE_BUDGET);
  }

  /** A download link for a message's original MIME, the full content behind a `truncated` message. */
  async originalLink(mailboxId: string, conversationId: string, messageId: string): Promise<AttachmentLinkResponse> {
    const { messages } = await this.load(mailboxId, conversationId);
    const m = messages.find((x) => x.id === messageId);
    if (!m) throw notFound();
    if (m.flags.includes("spam")) throw new AppError("forbidden", "Attachments on messages flagged as spam are blocked.");
    const ttl = 300;
    return { url: await this.d.blobs.downloadUrl(m.raw, "message.eml", ttl), expiresAt: new Date(this.now().getTime() + ttl * 1000).toISOString() };
  }

  /**
   * The newest of `messages` (sorted oldest first) whose views fit `budget` bytes, at most
   * MAX_PAGE_MESSAGES of them, oldest first, and a cursor to the rest. Always holds at least the newest
   * one, which `fitMessage` keeps under budget. Bodies are read BODY_READS_AT_ONCE at a time, newest
   * first, and only for messages that can still join the page, so a page reads at most
   * MAX_PAGE_MESSAGES bodies however long the thread is.
   */
  private async pageOf(conversationId: string, messages: MessageRecord[], budget: number): Promise<MessagePage> {
    const views: MessageView[] = [];
    let used = 0;
    let i = messages.length - 1;
    let full = false;
    while (i >= 0 && !full && views.length < MAX_PAGE_MESSAGES) {
      const take = Math.min(BODY_READS_AT_ONCE, MAX_PAGE_MESSAGES - views.length, i + 1);
      const batch = messages.slice(i + 1 - take, i + 1).reverse();
      const fitted = await Promise.all(batch.map(async (m) => fitMessage(await this.messageView(m), MESSAGE_BUDGET)));
      for (const view of fitted) {
        const size = encodedSize(view) + 1;
        if (views.length > 0 && used + size > budget) {
          full = true;
          break;
        }
        views.unshift(view);
        used += size;
        i--;
      }
    }
    const oldest = messages[i + 1];
    return { messages: views, ...(i >= 0 && oldest ? { olderMessagesCursor: encodeMessageCursor(conversationId, messageSortKey(oldest)) } : {}) };
  }

  private async messageView(m: MessageRecord): Promise<MessageView> {
    const raw = await this.d.blobs.get(m.body);
    const body: StoredBody = raw ? (JSON.parse(raw.toString("utf8")) as StoredBody) : { text: "(Message body unavailable.)", remoteContentBlocked: false };
    return {
      id: m.id,
      direction: m.direction,
      from: m.from,
      replyTo: m.replyTo,
      to: m.to,
      cc: m.cc,
      subject: m.subject,
      date: m.date,
      snippet: m.snippet,
      text: body.text,
      ...(body.html ? { html: body.html } : {}),
      remoteContentBlocked: body.remoteContentBlocked,
      attachments: m.attachments,
      flags: m.flags,
      ...(m.sentBy ? { sentBy: m.sentBy } : {}),
      ...(m.sendStatus ? { sendStatus: m.sendStatus } : {}),
    };
  }

  private replyDefaults(mailbox: MailboxConfig, c: ConversationRecord, messages: MessageRecord[], actor?: Actor): ConversationDetail["replyDefaults"] {
    const own = new Set(this.d.config.mailboxes.map((m) => m.address));
    const lastInbound = [...messages].reverse().find((m) => m.direction === "inbound");
    const lastAny = messages.at(-1);
    let to: Address[] = [];
    if (lastInbound) to = lastInbound.replyTo.length ? lastInbound.replyTo : [lastInbound.from];
    else if (lastAny) to = lastAny.to;
    to = to.filter((a) => !own.has(a.address));
    return {
      to,
      cc: [],
      subject: replySubject(lastInbound?.subject ?? c.subject),
      from: { address: mailbox.address, name: senderName(actor, this.d.config.senderOrganization) },
    };
  }

  async attachmentLink(mailboxId: string, conversationId: string, messageId: string, index: number): Promise<AttachmentLinkResponse> {
    const { messages } = await this.load(mailboxId, conversationId);
    const message = messages.find((m) => m.id === messageId);
    const meta = message?.attachments.find((a) => a.index === index);
    if (!message || !meta) throw notFound();
    if (message.flags.includes("spam")) throw new AppError("forbidden", "Attachments on messages flagged as spam are blocked.");
    const raw = await this.d.blobs.get(message.raw);
    if (!raw) throw notFound();
    const att = await extractAttachment(raw, index);
    if (!att) throw notFound();
    const ref = { bucket: this.d.config.appBucket, key: `attachments/${mailboxId}/${message.id}/${index}` };
    await this.d.blobs.put(ref, att.content, "application/octet-stream");
    const ttl = 300;
    return { url: await this.d.blobs.downloadUrl(ref, meta.filename, ttl), expiresAt: new Date(this.now().getTime() + ttl * 1000).toISOString() };
  }

  // State changes

  /** `at` defaults to now. */
  private audit(c: Pick<ConversationRecord, "mailboxId" | "id">, actor: Pick<Actor, "sub" | "name"> | "system", action: AuditEntry["action"], detail?: string, at?: string): AuditRecord {
    return {
      mailboxId: c.mailboxId,
      conversationId: c.id,
      at: at ?? this.now().toISOString(),
      actor: actor === "system" ? { sub: "system", name: "Blueprint Mail" } : { sub: actor.sub, name: actor.name },
      action,
      ...(detail ? { detail } : {}),
    };
  }

  private async changeState(
    actor: Actor,
    mailboxId: string,
    conversationId: string,
    expectedVersion: number,
    decide: (c: ConversationRecord) => { next: ConversationRecord; audit: AuditRecord } | undefined,
  ): Promise<ConversationSummary> {
    this.mailboxFor(mailboxId);
    if (!ID_PATTERN.test(conversationId)) throw notFound();
    const current = live(await this.d.store.getConversation(mailboxId, conversationId));
    if (!current) throw notFound();
    if (current.version !== expectedVersion) {
      throw new AppError("conflict", "This conversation changed since you loaded it.", this.toSummary(current));
    }
    const decided = decide(current);
    if (!decided) return this.toSummary(current);
    const next = { ...decided.next, version: current.version + 1 };
    try {
      await this.d.store.transact([conversationPut(next, current.version), auditPut(decided.audit)]);
    } catch (err) {
      if (err instanceof ConditionFailed) {
        const latest = live(await this.d.store.getConversation(mailboxId, conversationId));
        if (!latest) throw notFound();
        throw new AppError("conflict", "Someone else changed this conversation at the same time.", this.toSummary(latest));
      }
      throw err;
    }
    return this.toSummary(next);
  }

  async setStatus(actor: Actor, mailboxId: string, conversationId: string, req: StatusInput): Promise<ConversationSummary> {
    return this.changeState(actor, mailboxId, conversationId, req.expectedVersion, (c) => {
      const status = req.status;
      if (status === c.status) return undefined;
      return { next: { ...c, status }, audit: this.audit(c, actor, "status_changed", `${c.status} → ${status}`) };
    });
  }

  /** Moves a conversation to Trash. Anyone can restore it until it is purged (`purgeTrash`). */
  async trash(actor: Actor, mailboxId: string, conversationId: string, req: TrashInput): Promise<ConversationSummary> {
    return this.changeState(actor, mailboxId, conversationId, req.expectedVersion, (c) => {
      if (c.trashedAt) return undefined;
      return { next: { ...c, trashedAt: this.now().toISOString() }, audit: this.audit(c, actor, "trashed") };
    });
  }

  /** Brings a trashed conversation back to the inbox with the status it had. */
  async restore(actor: Actor, mailboxId: string, conversationId: string, req: TrashInput): Promise<ConversationSummary> {
    return this.changeState(actor, mailboxId, conversationId, req.expectedVersion, (c) => {
      if (!c.trashedAt) return undefined;
      const { trashedAt: _restored, ...rest } = c;
      return { next: rest, audit: this.audit(c, actor, "restored") };
    });
  }

  /**
   * Deletes every conversation trashed more than TRASH_RETENTION_DAYS ago: its rows, its message
   * bodies, its sent copies and the content kept with its send attempts. Runs once a day, and first
   * finishes any purge an earlier run started. One failed conversation does not stop the others; the
   * run then throws, so the error alarm fires, and the next run finishes it.
   *
   * The original received email stays in the inbound bucket, which Mail only reads, and the ingest
   * marker stays, so a redelivery or a rerun of the historical import does not bring it back.
   */
  async purgeTrash(): Promise<{ purged: number; kept: number }> {
    const cutoff = new Date(this.now().getTime() - TRASH_RETENTION_DAYS * 86_400_000).toISOString();
    const started = await this.allIn({ kind: "purging" });
    const due = (await this.allIn({ kind: "trash" })).filter((c) => c.trashedAt && c.trashedAt <= cutoff);
    let purged = 0;
    let kept = 0;
    let failed = 0;
    for (const c of [...started, ...due]) {
      try {
        (await this.purgeConversation(c.mailboxId, c.id, cutoff)) ? purged++ : kept++;
      } catch (err) {
        failed++;
        logger.error("trash purge failed for a conversation; the next run finishes it", { mailboxId: c.mailboxId, conversationId: c.id, error: errorInfo(err) });
      }
    }
    if (failed > 0) throw new Error(`${failed} conversation purge(s) failed; ${purged} purged`);
    return { purged, kept };
  }

  private async allIn(partition: ActivityPartition): Promise<ConversationRecord[]> {
    const all: ConversationRecord[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await this.d.store.queryActivity(partition, before, 100);
      all.push(...page.items);
      if (page.exhausted || page.items.length === 0) return all;
      before = activityKey(page.items.at(-1)!);
    }
  }

  /**
   * Three steps, each safe to repeat. (1) The conversation row becomes an empty tombstone, only at the
   * version read, so a conversation restored or changed meanwhile is kept; every later write to it
   * fails (`ConversationGone`). (2) Its other rows, stored objects, Message-ID rows and send-attempt
   * content are deleted, reading the partition again until it is empty, which also catches a row
   * written while the tombstone went in. (3) The tombstone leaves the purging list. A run that stops
   * after (1) leaves the tombstone listed, and the next run carries on from (2).
   */
  private async purgeConversation(mailboxId: string, conversationId: string, cutoff: string): Promise<boolean> {
    let c = await this.d.store.getConversation(mailboxId, conversationId);
    if (!c || c.purgeDone) return false;
    if (!c.purgedAt) {
      if (!c.trashedAt || c.trashedAt > cutoff) return false;
      const tombstone = tombstoneOf(c, this.now().toISOString());
      try {
        await this.d.store.transact([conversationPut(tombstone, c.version)]);
      } catch (err) {
        if (err instanceof ConditionFailed) return false;
        throw err;
      }
      c = tombstone;
    }
    let messages = 0;
    for (let round = 0; ; round++) {
      const found = await this.d.store.getConversationWithItems(mailboxId, conversationId);
      if (!found || found.rowKeys.length === 0) break;
      if (round === 5) throw new Error("rows keep appearing in a conversation being purged");
      for (const m of found.messages) await this.purgeMessage(m);
      await this.d.store.deleteItems(found.rowKeys);
      messages += found.messages.length;
    }
    await this.d.store.transact([conversationPut({ ...c, purgeDone: true, version: c.version + 1 }, c.version)]);
    logger.info("purged trashed conversation", { mailboxId, conversationId, messages });
    return true;
  }

  /** Everything stored for one message outside the conversation's rows. Safe to repeat. */
  private async purgeMessage(m: MessageRecord): Promise<void> {
    await this.d.blobs.delete(m.body);
    if (m.raw.bucket === this.d.config.appBucket) await this.d.blobs.delete(m.raw);
    let attempt = m.direction === "outbound" ? await this.attemptOf(m) : undefined;
    const ids = new Set([m.rfcMessageId, m.inReplyTo, ...m.references, attempt?.draft?.localRfcMessageId]);
    for (const id of ids) if (id) await this.d.store.deleteRfcIdIf(m.mailboxId, id, m.conversationId);
    // The attempt keeps its key and status, so a repeated request or a late SES event still finds it,
    // but not the message: without a draft, nothing records the message again (`applySesEvent`). Both
    // writes are conditional on the copy they read, so neither can put back what the other changed.
    for (let tries = 0; attempt?.draft; tries++) {
      if (tries === 3) throw new Error("send attempt keeps changing during purge");
      const { draft: _purged, ...rest } = attempt;
      const stripped = { ...rest, recipients: [], updatedAt: laterThan(attempt.updatedAt, this.now()) };
      if (await this.d.store.putAttemptIf(stripped, attempt.status, attempt.updatedAt)) break;
      attempt = await this.attemptOf(m);
    }
  }

  /** The send attempt that produced an outbound message, found the way SES events find it. */
  private async attemptOf(m: MessageRecord): Promise<SendAttemptRecord | undefined> {
    const unknownKey = m.providerMessageId.startsWith("unknown:") ? m.providerMessageId.slice("unknown:".length) : undefined;
    const pointer = unknownKey
      ? m.sentBy && { actorSub: m.sentBy.sub, requestKey: unknownKey }
      : await this.d.store.getProviderIndex(m.providerMessageId);
    if (!pointer) return undefined;
    const a = await this.d.store.getAttempt(pointer.actorSub, pointer.requestKey);
    return a?.conversationId === m.conversationId && a.messageId === m.id ? a : undefined;
  }

  // Sending

  async reply(actor: Actor, mailboxId: string, conversationId: string, req: ReplyInput): Promise<SendResponse> {
    const mailbox = this.mailboxFor(mailboxId);
    if (!ID_PATTERN.test(conversationId)) throw notFound();
    return this.send(actor, mailbox, "reply", req, conversationId, undefined);
  }

  async compose(actor: Actor, req: ComposeInput): Promise<SendResponse> {
    const mailbox = this.mailboxFor(req.mailboxId);
    return this.send(actor, mailbox, "compose", req, undefined, req.subject);
  }

  /** Product limits on a send; the request's shape was checked at the boundary (schemas.ts). */
  private validateSend(req: ReplyInput): { to: Address[]; cc: Address[]; html: string; text: string; attachments: { filename: string; contentType: string; content: Buffer }[] } {
    const { to, cc } = req;
    if (new Set([...to, ...cc].map((a) => a.address)).size > MAX_RECIPIENTS) throw invalid(`At most ${MAX_RECIPIENTS} recipients.`);
    if (req.html.length > MAX_COMPOSED_HTML) throw invalid("The message is too long.");
    const body = composeBody(req.html);
    const list = req.attachments ?? [];
    // A file alone is a message, as the composer allows ("Write a message or attach a file.").
    if (isBlank(body) && list.length === 0) throw invalid("The message is empty.");
    if (body.text.length > MAX_TEXT) throw invalid("The message is too long.");
    if (list.length > MAX_ATTACHMENTS) throw invalid(`At most ${MAX_ATTACHMENTS} attachments.`);
    let total = 0;
    const attachments = list.map((a, i) => {
      const content = Buffer.from(a.contentBase64, "base64");
      total += content.length;
      return { filename: safeFilename(a.filename, i), contentType: a.contentType, content };
    });
    if (total > MAX_ATTACHMENT_BYTES) throw invalid("Attachments are limited to 4 MB in total.");
    return { to, cc, html: body.html, text: body.text, attachments };
  }

  private isStale(a: SendAttemptRecord): boolean {
    return a.status === "pending" && this.now().getTime() - Date.parse(a.updatedAt) > PENDING_STALE_MS;
  }

  private attemptView(a: SendAttemptRecord): SendAttemptView {
    const stale = this.isStale(a);
    const status: SendStatus = stale ? "unknown" : a.status;
    const error = stale
      ? { category: "unknown" as const, message: "No confirmation from SES. The message may or may not have been sent." }
      : a.error;
    return {
      requestKey: a.requestKey,
      status,
      mailboxId: a.mailboxId,
      conversationId: a.conversationId,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
      ...(error ? { error } : {}),
    };
  }

  async sendAttempt(actor: Actor, requestKey: string): Promise<SendAttemptView> {
    if (!REQUEST_KEY_PATTERN.test(requestKey)) throw notFound();
    const a = await this.d.store.getAttempt(actor.sub, requestKey.toLowerCase());
    if (!a) throw notFound();
    return this.attemptView(a);
  }

  /**
   * Claim each member's request key before sending. A retry returns the existing outcome unless the
   * previous attempt definitely did not send. Save the outbox pointer before calling SES so a delivery
   * event can finish recording the send if the API call ends early.
   */
  private async send(
    actor: Actor,
    mailbox: MailboxConfig,
    kind: "reply" | "compose",
    req: ReplyInput,
    conversationId: string | undefined,
    subject: string | undefined,
  ): Promise<SendResponse> {
    if (mailbox.provider !== "ses") throw new AppError("mailbox_unavailable", "This mailbox isn't connected for sending yet.");
    const input = this.validateSend(req);
    const payloadHash = createHash("sha256")
      .update(
        JSON.stringify({
          kind,
          mailboxId: mailbox.id,
          conversationId,
          subject,
          to: input.to,
          cc: input.cc,
          html: input.html,
          quotePrevious: kind === "reply" && req.quotePrevious === true,
          attachments: input.attachments.map((a) => [a.filename, a.contentType, createHash("sha256").update(a.content).digest("hex")]),
        }),
      )
      .digest("hex");

    let conversation: ConversationRecord | undefined;
    if (conversationId) {
      conversation = live(await this.d.store.getConversation(mailbox.id, conversationId));
      if (!conversation) throw notFound();
      if (kind === "reply" && req.expectedLatestMessageId !== undefined) await this.refuseIfNewer(actor, conversation, req);
    }
    const targetConversationId = conversationId ?? newId(this.now().getTime());
    const nowIso = this.now().toISOString();
    let attempt: SendAttemptRecord = {
      requestKey: req.requestKey,
      actorSub: actor.sub,
      actorName: actor.name,
      mailboxId: mailbox.id,
      conversationId: targetConversationId,
      kind,
      payloadHash,
      recipients: [...input.to, ...input.cc].map((a) => a.address),
      status: "pending",
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Idempotency: a key is claimed once. Only a definite non-send ("failed") may be retried with the same key.
    if (!(await this.d.store.putAttemptIf(attempt, "absent"))) {
      const existing = await this.d.store.getAttempt(actor.sub, req.requestKey);
      if (!existing) throw new AppError("internal", "Send state couldn't be read.");
      if (existing.payloadHash !== payloadHash) throw new AppError("conflict", "This request key was already used for a different message.");
      if (existing.status !== "failed") return this.existingResult(existing);
      attempt = { ...attempt, conversationId: existing.conversationId, createdAt: existing.createdAt };
      if (!(await this.d.store.putAttemptIf(attempt, "failed"))) {
        const latest = await this.d.store.getAttempt(actor.sub, req.requestKey);
        return this.existingResult(latest ?? existing);
      }
    }

    let quota: Awaited<ReturnType<MailService["consumeQuotas"]>>;
    try {
      quota = await this.consumeQuotas(actor);
    } catch (err) {
      return this.failBeforeSend(attempt, undefined, err);
    }
    if (!quota.ok) {
      await this.failAttempt(attempt, "quota", quota.message);
      throw new AppError("quota_exceeded", quota.message);
    }
    const releaseQuota = quota.release;

    // Anything that fails before the provider call marks the attempt failed (retryable, nothing sent)
    // and returns the quota, instead of leaving it pending until it reads as "unknown".
    let raw: Buffer;
    try {
      const messages = conversation ? (await this.d.store.getConversationWithItems(mailbox.id, conversation.id))?.messages ?? [] : [];
      messages.sort((a, b) => (a.date < b.date ? -1 : 1));
      const parent = [...messages].reverse().find((m) => m.direction === "inbound") ?? messages.at(-1);
      const quote = kind === "reply" && req.quotePrevious === true && parent ? await this.quoteOf(parent) : undefined;
      const body = { html: input.html + (quote?.html ?? ""), text: input.text + (quote?.text ?? "") };
      const domain = mailbox.address.split("@")[1]!;
      const messageId = newId(this.now().getTime());
      const localRfcMessageId = newMessageId(messageId, domain);
      const finalSubject = subject ?? replySubject(parent?.subject ?? conversation?.subject ?? "");
      const references = parent ? replyReferences(parent.references, parent.rfcMessageId) : [];
      const from = { address: mailbox.address, name: senderName(actor, this.d.config.senderOrganization) };
      raw = await buildMime({
        from,
        to: input.to,
        cc: input.cc,
        subject: finalSubject,
        text: body.text,
        html: body.html,
        inReplyTo: parent?.rfcMessageId,
        references,
        attachments: input.attachments,
        messageId: localRfcMessageId,
      });
      const rawRef = { bucket: this.d.config.appBucket, key: `sent/${mailbox.id}/${messageId}.eml` };
      const bodyRef = { bucket: this.d.config.appBucket, key: `bodies/${mailbox.id}/${messageId}.json` };
      await this.d.blobs.put(rawRef, raw, "message/rfc822");
      const display = sanitizeEmailHtml(body.html, { ownImages: `${this.d.config.webBaseUrl}/brand/` });
      await this.d.blobs.put(
        bodyRef,
        JSON.stringify({ text: body.text, html: display.html, remoteContentBlocked: display.remoteContentBlocked } satisfies StoredBody),
        "application/json",
      );
      const draft: SendDraft = {
        mailboxId: mailbox.id,
        conversationId: targetConversationId,
        id: messageId,
        direction: "outbound",
        localRfcMessageId,
        ...(parent?.rfcMessageId ? { inReplyTo: parent.rfcMessageId } : {}),
        references,
        from,
        replyTo: [],
        to: input.to,
        cc: input.cc,
        subject: finalSubject,
        date: this.now().toISOString(),
        snippet: snippetOf(input.text),
        // From the built message, so indexes match what downloads read (embedded images are parts too).
        attachments: await listAttachments(raw),
        flags: [],
        raw: rawRef,
        body: bodyRef,
        sentBy: { sub: actor.sub, name: actor.name },
        sendRequestKey: req.requestKey,
      };
      // Stored before the provider call, so a later SES event can record the message if this process dies.
      const prepared: SendAttemptRecord = { ...attempt, messageId, draft, updatedAt: this.now().toISOString() };
      await this.d.store.transact([
        attemptPut(prepared, "pending"),
        outboxPut({ messageId, actorSub: actor.sub, requestKey: req.requestKey, mailboxId: mailbox.id }),
      ]);
      attempt = prepared;
    } catch (err) {
      return this.failBeforeSend(attempt, releaseQuota, err);
    }

    const outcome = await this.d.transport.sendRaw({ from: sesFromAddress(raw, mailbox.address), recipients: attempt.recipients, raw, tags: { [SEND_TAG]: attempt.messageId! } });

    if (outcome.kind === "rejected" || outcome.kind === "throttled") {
      await releaseQuota();
      await this.failAttempt(attempt, outcome.kind, outcome.message);
      if (conversation) await this.d.store.transact([auditPut(this.audit(conversation, actor, "send_failed", outcome.message))]);
      const failed: SendAttemptRecord = { ...attempt, status: "failed", error: { category: outcome.kind, message: outcome.message } };
      return { attempt: this.attemptView(failed), conversation: conversation ? this.toSummary(conversation) : this.placeholderSummary(failed) };
    }

    const providerMessageId = outcome.kind === "accepted" ? outcome.providerMessageId : undefined;
    let settled: SendAttemptRecord = {
      ...attempt,
      status: outcome.kind === "accepted" ? "accepted" : "unknown",
      updatedAt: this.now().toISOString(),
      ...(providerMessageId ? { providerMessageId } : {}),
      ...(outcome.kind === "unknown" ? { error: { category: "unknown" as const, message: outcome.message } } : {}),
    };
    // Record the outcome first, on its own, so it survives any later conversation write conflict.
    const settleItems = [attemptPut(settled, "pending")];
    if (providerMessageId) settleItems.push(providerIndexPut(this.providerIndex(settled, providerMessageId)));
    try {
      await this.d.store.transact(settleItems);
    } catch (err) {
      if (err instanceof ConditionFailed) {
        // An SES event for this message settled the attempt first; its state is at least as recent.
        const latest = await this.d.store.getAttempt(actor.sub, req.requestKey);
        if (!latest) throw err;
        settled = latest;
      } else {
        // SES has the message, so the member is told it was sent. The attempt stays pending until the
        // SES event for the message settles it (the event finds it through the outbox pointer).
        logger.error("send outcome could not be stored", { mailboxId: mailbox.id, requestKey: req.requestKey, error: errorInfo(err) });
      }
    }

    const recorded = await this.recordSent(settled, "api", outcome.kind === "unknown" ? outcome.message : undefined);
    return { attempt: this.attemptView(settled), conversation: recorded.summary };
  }

  /**
   * When a reply supplies the last message it saw, return a conflict if a newer message is already
   * stored. This is a stale-view check. The same request key can still retrieve its existing send attempt.
   */
  private async refuseIfNewer(actor: Actor, conversation: ConversationRecord, req: ReplyInput): Promise<void> {
    const expected = req.expectedLatestMessageId;
    const found = await this.d.store.getConversationWithItems(conversation.mailboxId, conversation.id);
    if (!found) throw notFound();
    const others = found.messages.filter((m) => m.sendRequestKey !== req.requestKey || m.sentBy?.sub !== actor.sub);
    const seen = found.messages.find((m) => m.id === expected);
    const newer = others.filter((m) => m.id !== expected && (!seen || m.date > seen.date || (m.date === seen.date && m.id > seen.id)));
    const newest = newer.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)).at(-1);
    if (!newest) return;
    // A send already made with this key is answered by the idempotent path below, not refused.
    const existing = await this.d.store.getAttempt(actor.sub, req.requestKey);
    if (existing && existing.status !== "failed") return;
    const who = newest.direction === "outbound" ? newest.sentBy?.name ?? "Someone else" : newest.from.name || newest.from.address;
    const what = newest.direction === "outbound" ? "replied" : "wrote";
    throw new AppError("conflict", `${who} ${what} after you opened this conversation. Nothing was sent.`, this.toSummary(found.conversation));
  }

  private providerIndex(a: SendAttemptRecord, providerMessageId: string): ProviderMessageIndex {
    return { providerMessageId, actorSub: a.actorSub, requestKey: a.requestKey, mailboxId: a.mailboxId, conversationId: a.conversationId, messageId: a.messageId! };
  }

  /**
   * Writes the sent message, its Message-ID index rows, the conversation change and the "who replied"
   * audit entry in one transaction, so the message is never stored without being counted in its
   * conversation. Safe to call from both the api and the SES event path: whoever comes second finds the
   * message already written (`recorded: false`) and changes nothing.
   *
   * If the write fails, the api (`path` "api") still answers with the accepted send, since SES has the
   * message, and writes nothing on its own: the SES event for the message records it. The event path
   * (`path` "event") throws instead, so the event is retried and, after its retries, reaches the alarmed
   * dead-letter queue; it is never acknowledged with the message missing.
   */
  private async recordSent(attempt: SendAttemptRecord, path: "api" | "event", unknownDetail?: string): Promise<{ summary: ConversationSummary; recorded: boolean }> {
    const draft = attempt.draft!;
    const mailbox = this.mailboxFor(attempt.mailboxId);
    const { localRfcMessageId, ...fields } = draft;
    const status = attempt.status;
    // SES replaces our Message-ID; once its ID is known, that is the one recipients reply to.
    const sesRfcId = attempt.providerMessageId ? this.d.transport.rfcMessageId(attempt.providerMessageId) : undefined;
    const message: MessageRecord = {
      ...fields,
      providerMessageId: attempt.providerMessageId ?? `unknown:${attempt.requestKey}`,
      rfcMessageId: sesRfcId ?? localRfcMessageId,
      sendStatus: status,
    };
    const sent = SENT_STATUSES.has(status);
    const sender = { sub: attempt.actorSub, name: attempt.actorName };
    const auditAction: AuditEntry["action"] = !sent ? "send_unknown" : attempt.kind === "reply" ? "replied" : "composed";
    const auditDetail = !sent ? unknownDetail ?? UNKNOWN_SEND : `To ${message.to.map((a) => a.address).join(", ")}`;
    let rfcItems = [localRfcMessageId, ...(sesRfcId ? [sesRfcId] : [])].map((id) => rfcIndexPut(mailbox.id, id, message.conversationId, message.id));
    const current = async () => {
      const c = live(await this.d.store.getConversation(mailbox.id, message.conversationId));
      return c ? this.toSummary(c) : this.placeholderSummary(attempt);
    };
    for (;;) {
      try {
        const summary = await this.writeWithConversation(
          mailbox.id,
          message.conversationId,
          (c) => this.withSentMessage(c ?? newSentConversation(mailbox, message), message, sent, (c?.messageCount ?? 0) + 1, mailbox),
          [messagePut(message), ...rfcItems],
          // Dated when it was sent: a send recorded late, from an SES event, keeps its place in the history.
          (c) => this.audit(c, sender, auditAction, auditDetail, message.date),
        );
        return { summary, recorded: true };
      } catch (err) {
        if (err instanceof ConditionFailed) {
          // The message is already stored, with its conversation change: the other path recorded it.
          if (err.reasons[0] === "ConditionalCheckFailed") return { summary: await current(), recorded: false };
          // A Message-ID already belongs to another stored message (our own copy, received back into this
          // mailbox before the send was recorded). That index row keeps pointing there; record without it.
          const kept = rfcItems.filter((_, i) => err.reasons[i + 1] !== "ConditionalCheckFailed");
          if (kept.length < rfcItems.length) {
            rfcItems = kept;
            continue;
          }
        }
        if (path === "event") throw err;
        logger.error("sent message could not be recorded; its SES event will record it", {
          mailboxId: mailbox.id,
          conversationId: message.conversationId,
          requestKey: attempt.requestKey,
          error: errorInfo(err),
        });
        return { summary: await current().catch(() => this.placeholderSummary(attempt)), recorded: false };
      }
    }
  }

  /**
   * The conversation after a sent message joins it. The message is always counted and puts the
   * conversation in Sent; it sets the preview, direction, read state and status only while it is the
   * newest activity, so a reply that finishes after newer inbound mail leaves that mail unread and in
   * Needs response.
   */
  private withSentMessage(base: ConversationRecord, message: MessageRecord, sent: boolean, messageCount: number, mailbox: MailboxConfig): ConversationRecord {
    const newest = message.date >= base.lastActivityAt;
    const next: ConversationRecord = {
      ...base,
      messageCount,
      lastOutboundAt: maxIso(base.lastOutboundAt ?? "", message.date),
      ...(newest
        ? {
            snippet: message.snippet,
            lastActivityAt: message.date,
            lastDirection: "outbound" as const,
            status: sent && base.status !== "resolved" ? ("waiting" as const) : base.status,
            unread: false,
          }
        : {}),
      // Replying from Trash brings the conversation back, even when the reply is not the newest activity.
      trashedAt: undefined,
    };
    return { ...next, searchText: searchText(next, mailbox) };
  }

  /** For a send whose conversation row does not exist (yet): what the client can show meanwhile. */
  private placeholderSummary(a: SendAttemptRecord): ConversationSummary {
    return {
      mailboxId: a.mailboxId,
      id: a.conversationId,
      subject: a.draft?.subject ?? "",
      participants: a.draft?.to ?? [],
      snippet: a.draft?.snippet ?? "",
      lastActivityAt: a.draft?.date ?? a.updatedAt,
      lastDirection: "outbound",
      messageCount: 0,
      status: "needs_response",
      unread: false,
      version: 0,
      flags: [],
    };
  }

  /** A repeated request: the stored outcome, or 409 while the first request is still sending. */
  private async existingResult(a: SendAttemptRecord): Promise<SendResponse> {
    if (a.status === "pending" && !this.isStale(a)) {
      throw new AppError("send_in_progress", "This message is still being sent. Check its status in a moment.");
    }
    const c = live(await this.d.store.getConversation(a.mailboxId, a.conversationId));
    return { attempt: this.attemptView(a), conversation: c ? this.toSummary(c) : this.placeholderSummary(a) };
  }

  private async failBeforeSend(a: SendAttemptRecord, releaseQuota: (() => Promise<void>) | undefined, err: unknown): Promise<never> {
    logger.error("send failed before provider call", { mailboxId: a.mailboxId, requestKey: a.requestKey, error: errorInfo(err) });
    const message = "Nothing was sent. Try again.";
    await releaseQuota?.().catch((e: unknown) => logger.error("quota release failed", { requestKey: a.requestKey, error: errorInfo(e) }));
    // If this write fails too, the attempt stays pending and reads as unknown after two minutes.
    await this.failAttempt(a, "internal", message).catch((e: unknown) => logger.error("could not mark the attempt failed", { requestKey: a.requestKey, error: errorInfo(e) }));
    throw err instanceof AppError ? err : new AppError("internal", message);
  }

  private async failAttempt(a: SendAttemptRecord, category: "rejected" | "throttled" | "quota" | "internal", message: string): Promise<void> {
    await this.d.store.putAttemptIf({ ...a, status: "failed", error: { category, message }, updatedAt: this.now().toISOString() }, "pending");
  }

  private async consumeQuotas(actor: Actor): Promise<{ ok: true; release: () => Promise<void> } | { ok: false; message: string }> {
    const now = this.now();
    const hour = now.toISOString().slice(0, 13);
    const day = now.toISOString().slice(0, 10);
    const ttl = Math.floor(now.getTime() / 1000) + 3 * 86400;
    const { perUserHour, globalDay } = this.d.config.quota;
    if (!(await this.d.store.consumeQuota(`user#${actor.sub}`, hour, perUserHour, ttl))) {
      return { ok: false, message: `You can send ${perUserHour} messages per hour. Try again later.` };
    }
    if (!(await this.d.store.consumeQuota("global", day, globalDay, ttl))) {
      await this.d.store.releaseQuota(`user#${actor.sub}`, hour);
      return { ok: false, message: `Blueprint Mail has hit its daily limit of ${globalDay} messages. Try again tomorrow.` };
    }
    return {
      ok: true,
      release: async () => {
        await this.d.store.releaseQuota(`user#${actor.sub}`, hour);
        await this.d.store.releaseQuota("global", day);
      },
    };
  }

  /** Optimistic read-modify-write of a conversation together with other items, retried on version races. */
  private async writeWithConversation(
    mailboxId: string,
    conversationId: string,
    mutate: (c: ConversationRecord | undefined) => ConversationRecord,
    items: Parameters<MailStore["transact"]>[0],
    audit?: (c: ConversationRecord) => AuditRecord,
  ): Promise<ConversationSummary> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const current = await this.d.store.getConversation(mailboxId, conversationId);
      if (current?.purgedAt) throw new ConversationGone(`conversation ${conversationId} is purged`);
      const next = { ...mutate(current), version: (current?.version ?? 0) + 1 };
      try {
        await this.d.store.transact([...items, conversationPut(next, current?.version ?? 0), ...(audit ? [auditPut(audit(next))] : [])]);
        return this.toSummary(next);
      } catch (err) {
        if (!(err instanceof ConditionFailed)) throw err;
        const convReason = err.reasons[items.length];
        if (convReason !== "ConditionalCheckFailed") throw err;
      }
    }
    throw new AppError("internal", "The conversation is changing too quickly; reload and check the Sent view.");
  }

  // Ingestion

  /** Ingests one received message for every configured SES mailbox among its envelope recipients. */
  async ingest(envelope: ReceiptEnvelope, loadRaw: () => Promise<Buffer | undefined>): Promise<{ stored: string[]; skipped: string[]; quarantined?: string }> {
    const sesMailboxes = this.d.config.mailboxes.filter((m) => m.provider === "ses");
    const targets = sesMailboxes.filter((m) => envelope.recipients.includes(m.address));
    if (targets.length === 0) {
      await this.d.store.putQuarantine({ sesMessageId: envelope.sesMessageId, reason: "no_known_recipient", recipients: envelope.recipients, at: this.now().toISOString() });
      return { stored: [], skipped: [], quarantined: "no_known_recipient" };
    }
    if (envelope.verdicts.virus === "FAIL") {
      await this.d.store.putQuarantine({ sesMessageId: envelope.sesMessageId, reason: "virus", recipients: envelope.recipients, at: this.now().toISOString() });
      return { stored: [], skipped: [], quarantined: "virus" };
    }
    const raw = await loadRaw();
    if (!raw) throw new Error(`Raw message ${envelope.sesMessageId} not found yet`); // retried by SQS
    let parsed: ParsedMessage;
    try {
      parsed = await parseRaw(raw);
    } catch {
      await this.d.store.putQuarantine({ sesMessageId: envelope.sesMessageId, reason: "unparseable", recipients: envelope.recipients, at: this.now().toISOString() });
      return { stored: [], skipped: [], quarantined: "unparseable" };
    }
    const stored: string[] = [];
    const skipped: string[] = [];
    for (const mailbox of targets) {
      (await this.ingestFor(mailbox, envelope, parsed)) ? stored.push(mailbox.id) : skipped.push(mailbox.id);
    }
    return { stored, skipped };
  }

  private async ingestFor(mailbox: MailboxConfig, envelope: ReceiptEnvelope, parsed: ParsedMessage): Promise<boolean> {
    const store = this.d.store;
    // A redelivered receipt is recognised by its SES message ID; nothing else makes two receipts one.
    if (await store.getIngestMarker(mailbox.id, envelope.sesMessageId)) return false;
    const rfcId = parsed.rfcMessageId ?? `<ses-${envelope.sesMessageId}@inbound.invalid>`;
    const contentHash = contentHashOf(parsed);
    const known = await store.findConversationByRfcId(mailbox.id, rfcId);
    // Another receipt with this Message-ID is the same message only when it is our own sent copy or
    // has the same content. A sender reusing a Message-ID for a changed message gets it stored too.
    const reused = known?.kind === "message" ? await this.reusedMessageId(mailbox, rfcId, known.conversationId, contentHash) : false;
    if (known?.kind === "message" && !reused) {
      await store.transact([ingestMarkerPut(mailbox.id, envelope.sesMessageId, known.conversationId, this.now().toISOString())]).catch((err) => {
        if (!(err instanceof ConditionFailed)) throw err;
      });
      return false;
    }

    // The parent first, then the thread's other ancestors, newest first; then a later message of this
    // thread that arrived earlier and referenced this one (`known` as a ref row).
    const refs = [...new Set([parsed.inReplyTo, ...[...parsed.references].reverse()].filter((r): r is string => Boolean(r) && r !== rfcId))];
    // Every retained reference is looked up (the parser keeps at most LIMITS.references, plus
    // In-Reply-To), so an older known ancestor still threads the message when the newer ones are
    // unknown; only the index rows written below are capped.
    let conversationId: string | undefined;
    for (const ref of refs) {
      conversationId = await this.threadOf(mailbox, ref);
      if (conversationId) break;
    }
    if (reused) conversationId = known!.conversationId;
    conversationId ??= known?.conversationId;
    // A purged conversation stays deleted: mail that threads to it starts a new one. (One purged while
    // this message is filed makes the write below throw `ConversationGone`, and the SQS retry lands here.)
    if (conversationId && (await store.getConversation(mailbox.id, conversationId))?.purgedAt) conversationId = undefined;
    conversationId ??= newId(Date.parse(envelope.timestamp) || this.now().getTime());

    if (parsed.cut) logger.warn("inbound headers cut to their limits", { mailboxId: mailbox.id, sesMessageId: envelope.sesMessageId, fields: parsed.cut });
    const flags: MessageFlag[] = [];
    if (envelope.verdicts.spam === "FAIL") flags.push("spam");
    if (envelope.verdicts.dmarc === "FAIL" || (envelope.verdicts.spf !== "PASS" && envelope.verdicts.dkim !== "PASS")) flags.push("auth_failed");

    const from = parsed.from ?? { address: "unknown@invalid" };
    const messageId = newId(Date.parse(envelope.timestamp) || this.now().getTime());
    const date = envelope.timestamp || parsed.date || this.now().toISOString();
    const bodyRef = { bucket: this.d.config.appBucket, key: `bodies/${mailbox.id}/${messageId}.json` };
    await this.d.blobs.put(
      bodyRef,
      JSON.stringify({ text: parsed.text, ...(parsed.html ? { html: parsed.html } : {}), remoteContentBlocked: parsed.remoteContentBlocked } satisfies StoredBody),
      "application/json",
    );
    const message: MessageRecord = {
      mailboxId: mailbox.id,
      conversationId,
      id: messageId,
      direction: "inbound",
      providerMessageId: envelope.sesMessageId,
      rfcMessageId: rfcId,
      ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
      references: parsed.references,
      from,
      replyTo: parsed.replyTo,
      to: parsed.to,
      cc: parsed.cc,
      subject: parsed.subject,
      date,
      snippet: snippetOf(excerptOf(parsed.text, parsed.html)),
      attachments: parsed.attachments,
      flags,
      raw: { bucket: this.d.config.inboundBucket, key: `${this.d.config.inboundPrefix}${envelope.sesMessageId}` },
      body: bodyRef,
      contentHash,
    };
    const own = new Set(this.d.config.mailboxes.map((m) => m.address));
    const correspondents = [from, ...parsed.replyTo].filter((a) => !own.has(a.address));
    const items = [
      messagePut(message),
      // The Message-ID keeps pointing at its first message; a reused one only joins its conversation.
      ...(reused ? [] : [rfcIndexPut(mailbox.id, rfcId, conversationId, messageId)]),
      ingestMarkerPut(mailbox.id, envelope.sesMessageId, conversationId, this.now().toISOString()),
    ];
    try {
      await this.writeWithConversation(
        mailbox.id,
        conversationId,
        (c) => {
          const base: ConversationRecord = c ?? {
            mailboxId: mailbox.id,
            id: conversationId!,
            subject: parsed.subject || "(no subject)",
            participants: [],
            snippet: "",
            lastActivityAt: date,
            lastDirection: "inbound",
            messageCount: 0,
            status: mailbox.inboundStatus,
            unread: true,
            version: 0,
            flags: [],
            searchText: "",
            createdAt: date,
          };
          const participants = [...base.participants];
          for (const a of correspondents) if (!participants.some((p) => p.address === a.address)) participants.push(a);
          const next: ConversationRecord = {
            ...base,
            participants: participants.slice(0, MAX_PARTICIPANTS),
            // An older message filed late (an import, a delayed delivery) leaves the newest message's preview.
            snippet: date >= base.lastActivityAt ? message.snippet : base.snippet,
            lastActivityAt: maxIso(base.lastActivityAt, date),
            lastDirection: date >= base.lastActivityAt ? "inbound" : base.lastDirection,
            messageCount: base.messageCount + 1,
            // A mailbox nobody answers never reopens a conversation, and neither does an automatic reply
            // (out of office) to one that exists; any other inbound mail does. Mail copied in by the
            // historical import is history: it starts resolved and read, and never reopens or marks unread.
            status: envelope.backfill
              ? c
                ? base.status
                : "resolved"
              : mailbox.inboundStatus === "resolved" || (c && parsed.autoReply)
                ? base.status
                : "needs_response",
            unread: envelope.backfill ? (c ? base.unread : false) : true,
            flags: [...new Set([...base.flags, ...flags])],
            // New mail brings a trashed conversation back to the inbox; imported history leaves it in Trash.
            trashedAt: envelope.backfill ? base.trashedAt : undefined,
          };
          return { ...next, searchText: searchText(next, mailbox) };
        },
        items,
        (c) => this.audit(c, "system", "ingested", `From ${from.address}`),
      );
    } catch (err) {
      if (err instanceof ConditionFailed) return false; // marker or Message-ID already written by a concurrent delivery
      throw err;
    }
    // So a message copied in midway, or arriving before its parent, joins this conversation. A missing
    // row only means a later message may start its own conversation, so this runs after the write.
    for (const ref of refs.slice(0, MAX_REFERENCE_ROWS)) await store.rfcRefPut(mailbox.id, ref, conversationId);
    return true;
  }

  /**
   * Whether a receipt whose Message-ID `rfcId` already belongs to a stored message is a different
   * message: none of the stored messages with that Message-ID is our own sent copy (outbound) or has the
   * same content. A message stored without a content hash counts as the same.
   */
  private async reusedMessageId(mailbox: MailboxConfig, rfcId: string, conversationId: string, contentHash: string): Promise<boolean> {
    const found = await this.d.store.getConversationWithItems(mailbox.id, conversationId);
    const same = found?.messages.filter((m) => m.rfcMessageId === rfcId) ?? [];
    if (same.length === 0 || same.some((m) => m.direction === "outbound" || !m.contentHash || m.contentHash === contentHash)) return false;
    logger.info("inbound message reuses a stored Message-ID with different content", { mailboxId: mailbox.id, conversationId });
    return true;
  }

  /** The conversation a referenced Message-ID belongs to in this mailbox. */
  private async threadOf(mailbox: MailboxConfig, ref: string): Promise<string | undefined> {
    const hit = await this.d.store.findConversationByRfcId(mailbox.id, ref);
    if (hit) return hit.conversationId;
    // A reply to one of our sends, whatever regional SES domain its Message-ID carries.
    const ses = /^<([A-Za-z0-9-]{1,100})@(?:[a-z0-9-]+\.)?amazonses\.com>$/i.exec(ref);
    if (!ses) return undefined;
    const index = await this.d.store.getProviderIndex(ses[1]!);
    return index?.mailboxId === mailbox.id ? index.conversationId : undefined;
  }

  // SES delivery events

  async applySesEvent(detail: SesEventDetail): Promise<"updated" | "ignored"> {
    const next = statusForEvent(detail);
    if (!next) return "ignored";
    const providerId = detail.mail?.messageId;
    if (!providerId) return "ignored";
    const found = await this.locateSend(detail, providerId);
    if (found === "not_ours") return "ignored";
    const attempt = found.pointer && (await this.d.store.getAttempt(found.pointer.actorSub, found.pointer.requestKey));
    if (!attempt) {
      // Every send stores its pointer before the provider call, so this is not a timing gap: retries
      // cannot help, and the event belongs in the alarmed dead-letter queue for a person to look at.
      logger.warn("SES event cannot be placed", { eventType: detail.eventType, providerMessageId: providerId, ...found.meta });
      throw new Error("SES event cannot be placed: no recorded send matches it");
    }
    if (attempt.messageId !== found.pointer!.messageId) {
      // An earlier try of a request key that failed before sending; the key was reused since.
      logger.warn("SES event for a superseded send attempt", { eventType: detail.eventType, providerMessageId: providerId, requestKey: attempt.requestKey });
      return "ignored";
    }

    const merged = precedence(attempt.status) >= precedence(next) ? attempt.status : next;
    const changed = merged !== attempt.status || attempt.providerMessageId !== providerId;
    let current = attempt;
    if (changed) {
      const updated: SendAttemptRecord = { ...attempt, status: merged, providerMessageId: providerId, updatedAt: laterThan(attempt.updatedAt, this.now()) };
      if (merged !== "unknown") delete updated.error;
      // The status change, its provider index row and its failure audit entry are one write, so a retry
      // after a failed write finds nothing half done.
      // Conditional on the copy read here, so a purge that stripped the attempt meanwhile is not undone.
      const items = [attemptPut(updated, attempt.status, attempt.updatedAt), providerIndexPut(this.providerIndex(updated, providerId))];
      // An attempt without a draft belongs to a purged conversation (`purgeMessage`): nothing is written there.
      if (["bounced", "complained", "rejected"].includes(merged) && attempt.draft) {
        items.push(auditPut(this.audit({ mailboxId: attempt.mailboxId, id: attempt.conversationId }, "system", "send_failed", failureDetail(merged, detail))));
      }
      try {
        await this.d.store.transact(items);
      } catch (err) {
        // Another event or the api changed the attempt first; throw so the retry applies this one on the new state.
        if (err instanceof ConditionFailed) throw new Error("send attempt changed concurrently");
        throw err;
      }
      current = updated;
    }
    const recorded = attempt.draft ? await this.syncSentMessage(current, attempt.status) : false;
    return changed || recorded ? "updated" : "ignored";
  }

  /**
   * Finds the attempt an SES event belongs to: by provider message ID once the api recorded it, else by
   * our tag or our Message-ID header (both carry our message ID). `not_ours` for mail that was not sent
   * from a configured mailbox and carries no Blueprint Mail tag.
   */
  private async locateSend(
    detail: SesEventDetail,
    providerId: string,
  ): Promise<"not_ours" | { pointer?: { actorSub: string; requestKey: string; messageId: string }; meta: Record<string, unknown> }> {
    const index = await this.d.store.getProviderIndex(providerId);
    if (index) return { pointer: index, meta: { mailboxId: index.mailboxId } };
    const sender = detail.mail?.source?.toLowerCase();
    const mailbox = this.d.config.mailboxes.find((m) => m.address === sender || sender?.endsWith(`<${m.address}>`));
    const tagged = detail.mail?.tags?.[SEND_TAG]?.[0];
    const header = detail.mail?.headers?.find((h) => h.name.toLowerCase() === "message-id")?.value?.trim();
    const fromHeader = header ? ourMessageId(header, this.d.config.mailboxes) : undefined;
    const messageId = tagged !== undefined && ID_PATTERN.test(tagged) ? tagged : fromHeader;
    const meta = { mailboxId: mailbox?.id, hasTag: tagged !== undefined, hasMessageIdHeader: header !== undefined };
    if (!messageId) return mailbox || tagged !== undefined ? { meta } : "not_ours";
    const pointer = await this.d.store.getOutbox(messageId);
    return { ...(pointer ? { pointer } : {}), meta: { ...meta, mailboxId: pointer?.mailboxId ?? mailbox?.id } };
  }

  /**
   * Makes the recorded message match the attempt: records it when the api never did (the process died
   * after the provider accepted it, or its write failed), else moves its status forward and, when an
   * unconfirmed send turns out to have been sent, moves the conversation to waiting as a normal send
   * would have. Every failed write throws, so the SES event is retried rather than acknowledged.
   * Returns whether this call recorded the message.
   */
  private async syncSentMessage(attempt: SendAttemptRecord, previous: SendStatus): Promise<boolean> {
    const find = async () => (await this.d.store.getConversationWithItems(attempt.mailboxId, attempt.conversationId))?.messages.find((m) => m.id === attempt.messageId);
    let msg = await find();
    if (!msg) {
      let recorded: boolean;
      try {
        recorded = (await this.recordSent(attempt, "event")).recorded;
      } catch (err) {
        // Its conversation was purged while the send was in flight: there is nowhere to record it.
        if (!(err instanceof ConversationGone)) throw err;
        logger.warn("sent message not recorded: its conversation was purged", { mailboxId: attempt.mailboxId, conversationId: attempt.conversationId, requestKey: attempt.requestKey });
        return false;
      }
      if (recorded) return true;
      // The api path recorded it meanwhile.
      msg = await find();
      if (!msg) throw new Error("sent message not found after it was recorded");
    }
    const providerId = attempt.providerMessageId!;
    const wasUnconfirmed = !SENT_STATUSES.has(msg.sendStatus ?? previous);
    if (msg.sendStatus !== attempt.status || msg.providerMessageId !== providerId) {
      const sesRfcId = this.d.transport.rfcMessageId(providerId);
      // Conditional on the stored status being earlier, so a slower event never moves it back (a delay
      // finishing after a bounce leaves it bounced).
      await this.d.store.settleMessage(msg, attempt.status, providerId, sesRfcId, earlierStatuses(attempt.status));
      await this.d.store.transact([rfcIndexPut(attempt.mailboxId, sesRfcId, attempt.conversationId, msg.id)]).catch((err) => {
        if (!(err instanceof ConditionFailed)) throw err;
      });
    }
    if (wasUnconfirmed && SENT_STATUSES.has(attempt.status)) {
      const sentAt = msg.date;
      const c = live(await this.d.store.getConversation(attempt.mailboxId, attempt.conversationId));
      // Only while this message is still the latest activity: a newer inbound message still needs a response.
      if (c && c.status === "needs_response" && c.lastActivityAt <= sentAt) {
        await this.writeWithConversation(
          attempt.mailboxId,
          attempt.conversationId,
          (latest) => (latest && latest.status === "needs_response" && latest.lastActivityAt <= sentAt ? { ...latest, status: "waiting" } : latest!),
          [],
        );
      }
    }
    return false;
  }

  /** The answered message, quoted below a reply. Built from its plain text, so nothing from its HTML is re-sent. */
  private async quoteOf(parent: MessageRecord): Promise<{ html: string; text: string }> {
    const raw = await this.d.blobs.get(parent.body);
    const stored = raw ? (JSON.parse(raw.toString("utf8")) as StoredBody) : undefined;
    const quoted = (stored?.text ?? "").trim().slice(0, MAX_QUOTE);
    const when = QUOTE_DATE.format(new Date(parent.date));
    const who = parent.from.name ? `${parent.from.name} <${parent.from.address}>` : `<${parent.from.address}>`;
    const intro = `On ${when}, ${who} wrote:`;
    const paragraphs = quoted
      .split(/\n{2,}/)
      .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
      .join("");
    return {
      // gmail_quote lets Gmail (and our own display) fold the quoted part.
      html: `<br><div class="gmail_quote"><div>${escapeHtml(intro)}</div><blockquote style="margin:0 0 0 0.8ex;border-left:1px solid #ccc;padding-left:1ex">${paragraphs}</blockquote></div>`,
      text: `\n\n${intro}\n${quoted.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n")}`,
    };
  }

  // "Open email" links from Discord

  /** Finds the conversation an SES-received message was filed under, for links posted by the webhook forwarder. */
  async findBySesMessage(mailboxId: string, sesMessageId: string): Promise<SesMessageLocation> {
    const mailbox = this.mailboxFor(mailboxId);
    if (!SES_MESSAGE_ID.test(sesMessageId)) throw notFound();
    const marker = await this.d.store.getIngestMarker(mailbox.id, sesMessageId);
    if (!marker) throw new AppError("not_found", "This email isn't in Blueprint Mail yet. Try again in a minute.");
    return { mailboxId: mailbox.id, conversationId: marker.conversationId };
  }

  // Signatures (per member)

  async listSignatures(actor: Actor): Promise<Signature[]> {
    const all = await this.d.store.listSignatures(actor.sub);
    return all.sort((a, b) => a.name.localeCompare(b.name)).map(signatureView);
  }

  async createSignature(actor: Actor, input: SignatureFields): Promise<Signature> {
    const fields = validSnippet(input, "signature");
    const id = newId(this.now().getTime());
    return signatureView(
      await this.changeSignatures(actor, (existing) => {
        if (existing.length >= MAX_SIGNATURES) throw invalid(`You can keep up to ${MAX_SIGNATURES} signatures.`);
        return { sub: actor.sub, id, ...fields, isDefault: input.isDefault === true || existing.length === 0, updatedAt: this.now().toISOString() };
      }),
    );
  }

  async updateSignature(actor: Actor, id: string, input: SignatureFields): Promise<Signature> {
    if (!ID_PATTERN.test(id)) throw notFound();
    const fields = validSnippet(input, "signature");
    return signatureView(
      await this.changeSignatures(actor, (existing) => {
        const current = existing.find((s) => s.id === id);
        if (!current) throw notFound();
        return { ...current, ...fields, isDefault: typeof input.isDefault === "boolean" ? input.isDefault : current.isDefault, updatedAt: this.now().toISOString() };
      }),
    );
  }

  async deleteSignature(actor: Actor, id: string): Promise<void> {
    if (!ID_PATTERN.test(id)) throw notFound();
    if (!(await this.d.store.deleteSignature(actor.sub, id))) throw notFound();
  }

  /**
   * Writes the signature `decide` returns from the member's current signatures; making it the default
   * clears the flag on their others in the same write. The write also bumps the member's signature-set
   * version, conditional on the version read first, so two changes decided from the same snapshot
   * cannot both land: the loser decides again from the winner's result.
   */
  private async changeSignatures(actor: Actor, decide: (existing: SignatureRecord[]) => SignatureRecord): Promise<SignatureRecord> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const version = await this.d.store.getSignatureVersion(actor.sub);
      const existing = await this.d.store.listSignatures(actor.sub);
      const sig = decide(existing);
      const items = [signatureVersionPut(actor.sub, version + 1), signaturePut(sig)];
      if (sig.isDefault) {
        for (const other of existing) if (other.id !== sig.id && other.isDefault) items.push(signaturePut({ ...other, isDefault: false }));
      }
      try {
        await this.d.store.transact(items);
        return sig;
      } catch (err) {
        if (!(err instanceof ConditionFailed)) throw err;
      }
    }
    throw new AppError("internal", "Your signatures are changing too quickly. Try again.");
  }

  // Templates (shared by the team)

  /**
   * Adds the starter templates the first time any member lists templates, so the team finds them on
   * first use without a deploy-time job. The marker and the templates are one conditional transaction:
   * two first requests cannot both add them, and a starter someone deleted is never added back. A
   * failure is logged and the list is served without them; a later list tries again.
   */
  private async seedStarterTemplates(): Promise<void> {
    if (this.startersSeeded) return;
    try {
      if (!(await this.d.store.hasStarterTemplatesMarker())) {
        const at = this.now();
        const system = { sub: "system", name: "Blueprint Mail" };
        const templates = STARTER_TEMPLATES.map(
          (s): Template => ({
            id: newId(at.getTime()),
            ...validSnippet({ name: s.name, html: s.paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("") }, "template"),
            ...validTemplateSubject(s.subject),
            createdBy: system,
            updatedBy: system,
            updatedAt: at.toISOString(),
            version: 1,
            starter: true,
          }),
        );
        await this.d.store.transact([starterTemplatesMarkerPut(at.toISOString(), templates.length), ...templates.map((t) => templatePut(t, 0))]);
      }
      this.startersSeeded = true;
    } catch (err) {
      // Usually a concurrent first request that added them; anything else is retried on the next list.
      if (await this.d.store.hasStarterTemplatesMarker().catch(() => false)) {
        this.startersSeeded = true;
        return;
      }
      logger.error("starter templates could not be added", { error: errorInfo(err) });
    }
  }

  async listTemplates(): Promise<Template[]> {
    await this.seedStarterTemplates();
    const all = await this.d.store.listTemplates();
    return all.sort((a, b) => a.name.localeCompare(b.name));
  }

  async createTemplate(actor: Actor, input: TemplateFields): Promise<Template> {
    const all = await this.d.store.listTemplates();
    if (all.length >= MAX_TEMPLATES) throw invalid(`The E-Board can keep up to ${MAX_TEMPLATES} templates.`);
    const t: Template = {
      id: newId(this.now().getTime()),
      ...validSnippet(input, "template"),
      ...validTemplateSubject(input.subject),
      createdBy: { sub: actor.sub, name: actor.name },
      updatedBy: { sub: actor.sub, name: actor.name },
      updatedAt: this.now().toISOString(),
      version: 1,
    };
    if (!(await this.d.store.putTemplate(t, 0))) throw new AppError("internal", "The template couldn't be saved.");
    return t;
  }

  async updateTemplate(actor: Actor, id: string, input: TemplateUpdate): Promise<Template> {
    if (!ID_PATTERN.test(id)) throw notFound();
    const expected = input.expectedVersion;
    const current = await this.d.store.getTemplate(id);
    if (!current) throw notFound();
    if (current.version !== expected) throw templateConflict(current);
    const next: Template = {
      ...current,
      ...validSnippet(input, "template"),
      updatedBy: { sub: actor.sub, name: actor.name },
      updatedAt: this.now().toISOString(),
      version: current.version + 1,
    };
    delete next.subject;
    delete next.starter;
    Object.assign(next, validTemplateSubject(input.subject));
    if (!(await this.d.store.putTemplate(next, current.version))) {
      const latest = await this.d.store.getTemplate(id);
      if (!latest) throw notFound();
      throw templateConflict(latest);
    }
    return next;
  }

  async deleteTemplate(id: string, expectedVersion: number): Promise<void> {
    if (!ID_PATTERN.test(id)) throw notFound();
    if (await this.d.store.deleteTemplate(id, expectedVersion)) return;
    const latest = await this.d.store.getTemplate(id);
    if (!latest) throw notFound();
    throw templateConflict(latest);
  }
}

const MAX_SIGNATURES = 20;
const MAX_PROFILE_NAME = 100;
const PROFILE_WRITE_ATTEMPTS = 5;
/** The upload form's lifetime. */
const PHOTO_UPLOAD_TTL = 5 * 60;
/** Photo links last about an hour; the app loads fresh ones with the team list. */
const PHOTO_LINK_TTL = 60 * 60;
const MAX_QUOTE = 20_000;
const QUOTE_DATE = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" });

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
const MAX_TEMPLATES = 200;
const MAX_SNIPPET_NAME = 80;
const MAX_TEMPLATE_SUBJECT = 200;

function signatureView(s: SignatureRecord): Signature {
  return { id: s.id, name: s.name, html: s.html, isDefault: s.isDefault, updatedAt: s.updatedAt };
}

/** Product limits on a signature or template; presence and types were checked at the boundary. */
function validSnippet(input: { name: string; html: string }, what: "signature" | "template"): { name: string; html: string } {
  const name = input.name;
  if (name.length > MAX_SNIPPET_NAME) throw invalid(`Keep the ${what} name under ${MAX_SNIPPET_NAME} characters.`);
  if (input.html.length > MAX_COMPOSED_HTML) throw invalid(`The ${what} is too long.`);
  const body = composeBody(input.html);
  if (isBlank(body)) throw invalid(`The ${what} is empty.`);
  return { name, html: body.html };
}

function validTemplateSubject(subject: string | null | undefined): { subject?: string } {
  if (subject === undefined || subject === null) return {};
  const s = subject.replace(/[\r\n]+/g, " ").trim();
  if (s.length > MAX_TEMPLATE_SUBJECT) throw invalid("The subject is too long.");
  return s ? { subject: s } : {};
}

function templateConflict(current: Template): AppError {
  return new AppError("conflict", `${current.updatedBy.name} changed this template. Review their version before saving again.`, current);
}

/** Our message ID from a Message-ID we set (`<messageId@mailbox domain>`), or undefined. */
function ourMessageId(header: string, mailboxes: MailboxConfig[]): string | undefined {
  const m = /^<([0-9a-z]{21})@([^<>@\s]+)>$/.exec(header);
  if (!m || !ID_PATTERN.test(m[1]!)) return undefined;
  const domain = m[2]!.toLowerCase();
  return mailboxes.some((b) => b.address.endsWith(`@${domain}`)) ? m[1] : undefined;
}

/** Later in this list wins: events can arrive in any order, and a delay is never final. */
const PRECEDENCE: SendStatus[] = ["pending", "unknown", "accepted", "delayed", "delivered", "rejected", "bounced", "complained"];
const precedence = (s: SendStatus) => PRECEDENCE.indexOf(s);
/** The statuses `status` may replace on a stored message: every one earlier in PRECEDENCE. */
const earlierStatuses = (status: SendStatus): SendStatus[] => PRECEDENCE.slice(0, Math.max(precedence(status), 0));

function statusForEvent(d: SesEventDetail): SendStatus | undefined {
  switch (d.eventType) {
    case "Send":
      return "accepted";
    case "DeliveryDelay":
      // The recipient's server deferred the message and SES keeps retrying; Delivery or Bounce follows.
      return "delayed";
    case "Delivery":
      return "delivered";
    case "Bounce":
      // Every SES bounce is final for this message. Transient and Undetermined ones say a later message
      // may get through; the audit entry says which.
      return "bounced";
    case "Complaint":
      return "complained";
    case "Reject":
      return "rejected";
    default:
      return undefined;
  }
}

/** What tells two receipts of one Message-ID apart: sender, subject, body and attachments. */
function contentHashOf(p: ParsedMessage): string {
  return createHash("sha256")
    .update(JSON.stringify([p.from?.address ?? "", p.subject, p.text, p.html ?? "", p.attachments.map((a) => [a.filename, a.contentType, a.size])]))
    .digest("hex");
}

/** The row of a conversation that a composed message starts. */
function newSentConversation(mailbox: MailboxConfig, message: MessageRecord): ConversationRecord {
  return {
    mailboxId: mailbox.id,
    id: message.conversationId,
    subject: message.subject,
    participants: message.to.slice(0, MAX_PARTICIPANTS),
    snippet: "",
    lastActivityAt: message.date,
    lastDirection: "outbound",
    messageCount: 0,
    status: "waiting",
    unread: false,
    version: 0,
    flags: [],
    searchText: "",
    createdAt: message.date,
  };
}

/** The audit detail of a failed delivery. A bounce that is not permanent may not recur on a later message. */
function failureDetail(status: SendStatus, d: SesEventDetail): string {
  if (status === "bounced" && d.eventType === "Bounce" && d.bounce?.bounceType !== "Permanent") {
    return "Delivery bounced (temporary or unknown reason: sending again later may work)";
  }
  return `Delivery ${status}`;
}

function maxIso(a: string, b: string): string {
  return a > b ? a : b;
}

function searchText(c: ConversationRecord, mailbox: MailboxConfig): string {
  return [c.subject, c.snippet, mailbox.address, ...c.participants.flatMap((p) => [p.address, p.name ?? ""])]
    .join(" ")
    .toLowerCase()
    .slice(0, 2000);
}
