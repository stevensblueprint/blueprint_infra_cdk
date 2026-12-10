import { randomBytes } from "node:crypto";
import type { ConversationStatus, SendStatus } from "./api-types.js";
import type {
  AuditRecord,
  ConversationRecord,
  MessageRecord,
  OutboxPointer,
  ProfileRecord,
  QuarantineRecord,
  SendAttemptRecord,
  SignatureRecord,
  TemplateRecord,
} from "./domain.js";

/**
 * The storage contract, implemented by `DynamoMailStore` and `MemoryMailStore`. Both build keys here,
 * and the store contract and service suites run against both.
 *
 * List queries use one index partition and sort by activity time, conversation ID and mailbox ID. The
 * status partition key is written with the conversation, so the item and its index attributes change
 * together. See docs/blueprint_mail.md for the key map and throughput tradeoff.
 */

/**
 * A trashed conversation moves to the trash partitions of the same indexes, so the inbox lists never
 * read it: "trash" (all mailboxes) and "mailboxTrash" hold Trash, and its status partition becomes
 * TRASH#<status>, which nothing lists.
 */
export type ActivityPartition =
  | { kind: "all" }
  | { kind: "status"; status: ConversationStatus }
  | { kind: "mailbox"; mailboxId: string }
  | { kind: "trash" }
  | { kind: "mailboxTrash"; mailboxId: string }
  /** Conversations whose purge started and has not finished (see `ConversationRecord.purgedAt`). */
  | { kind: "purging" };

export const ACTIVITY_SORT_KEY = "activityKey";
const INDEX_PARTITION_KEYS = { gsi1: "gsi1pk", gsi2: "gsi2pk", gsi3: "gsi3pk" } as const;
export type ActivityIndex = keyof typeof INDEX_PARTITION_KEYS;

/** The index, its partition-key attribute and the partition value that hold `p`. */
export function activityIndex(p: ActivityPartition): { index: ActivityIndex; attribute: string; value: string } {
  switch (p.kind) {
    case "mailbox":
      return { index: "gsi1", attribute: INDEX_PARTITION_KEYS.gsi1, value: `MB#${p.mailboxId}` };
    case "all":
      return { index: "gsi2", attribute: INDEX_PARTITION_KEYS.gsi2, value: "ALL" };
    case "status":
      return { index: "gsi3", attribute: INDEX_PARTITION_KEYS.gsi3, value: `ALL#${p.status}` };
    case "mailboxTrash":
      return { index: "gsi1", attribute: INDEX_PARTITION_KEYS.gsi1, value: `TRASH#MB#${p.mailboxId}` };
    case "trash":
      return { index: "gsi2", attribute: INDEX_PARTITION_KEYS.gsi2, value: "TRASH" };
    case "purging":
      return { index: "gsi2", attribute: INDEX_PARTITION_KEYS.gsi2, value: "PURGING" };
  }
}

export const activityKey = (c: Pick<ConversationRecord, "lastActivityAt" | "id" | "mailboxId">) => `${c.lastActivityAt}#${c.id}#${c.mailboxId}`;

// ---- keys ---------------------------------------------------------------------------------------

export interface ItemKey {
  pk: string;
  sk: string;
}

/**
 * Messages share a mailbox-scoped conversation partition for ordered reads. Send attempts use the
 * member ID and request key to scope idempotency to that member.
 */
export const keys = {
  conversation: (mailboxId: string, id: string): ItemKey => ({ pk: `CONV#${mailboxId}#${id}`, sk: "META" }),
  conversationPartition: (mailboxId: string, id: string) => `CONV#${mailboxId}#${id}`,
  message: (m: Pick<MessageRecord, "mailboxId" | "conversationId" | "date" | "id">): ItemKey => ({
    pk: `CONV#${m.mailboxId}#${m.conversationId}`,
    sk: `MSG#${m.date}#${m.id}`,
  }),
  rfcId: (mailboxId: string, rfcId: string): ItemKey => ({ pk: `RFCID#${mailboxId}#${rfcId}`, sk: "RFCID" }),
  /** Case-insensitive, so an "Open email" link finds the message whatever case the link carries. */
  ingest: (mailboxId: string, sesMessageId: string): ItemKey => ({ pk: `INGEST#${mailboxId}#${sesMessageId.toLowerCase()}`, sk: "INGEST" }),
  attempt: (sub: string, requestKey: string): ItemKey => ({ pk: `SEND#${sub}#${requestKey}`, sk: "SEND" }),
  provider: (providerMessageId: string): ItemKey => ({ pk: `SESMSG#${providerMessageId}`, sk: "SESMSG" }),
  outbox: (messageId: string): ItemKey => ({ pk: `OUTBOX#${messageId}`, sk: "OUTBOX" }),
  quota: (scope: string, window: string): ItemKey => ({ pk: `QUOTA#${scope}#${window}`, sk: "QUOTA" }),
  quarantine: (sesMessageId: string): ItemKey => ({ pk: `QUARANTINE#${sesMessageId}`, sk: "QUARANTINE" }),
  signature: (sub: string, id: string): ItemKey => ({ pk: `SIG#${sub}`, sk: `SIG#${id}` }),
  signaturePartition: (sub: string) => `SIG#${sub}`,
  /** A member's signature-set version: every signature write bumps it, so concurrent default changes serialize. */
  signatureVersion: (sub: string): ItemKey => ({ pk: `SIGVER#${sub}`, sk: "SIGVER" }),
  template: (id: string): ItemKey => ({ pk: "TEMPLATES", sk: `TPL#${id}` }),
  templatePartition: "TEMPLATES",
  /** One partition for the team: a few dozen members at most, read whole by GET /api/team. */
  profile: (sub: string): ItemKey => ({ pk: "PROFILES", sk: `PROFILE#${sub}` }),
  profilePartition: "PROFILES",
  /** Written once, in the same transaction as the starter templates, so they are added once per table. */
  starterTemplatesMarker: { pk: "SEED#starter-templates", sk: "SEED" } satisfies ItemKey,
};

/** Attributes that exist only for the table's keys, removed before a record leaves the store. */
const KEY_ATTRIBUTES = new Set(["pk", "sk", "type", "ttl", ACTIVITY_SORT_KEY, ...Object.values(INDEX_PARTITION_KEYS)]);

export function recordOf<T>(item: Record<string, unknown> | undefined): T | undefined {
  if (!item) return undefined;
  return Object.fromEntries(Object.entries(item).filter(([k]) => !KEY_ATTRIBUTES.has(k))) as T;
}

export function conversationItem(c: ConversationRecord): Record<string, unknown> {
  const sort = activityKey(c);
  if (c.purgedAt) {
    // A tombstone is in no view; only an unfinished purge stays listed, so the next run finds it.
    const purging = c.purgeDone ? {} : { [INDEX_PARTITION_KEYS.gsi2]: activityIndex({ kind: "purging" }).value, [ACTIVITY_SORT_KEY]: sort };
    return { ...keys.conversation(c.mailboxId, c.id), type: "conversation", ...purging, ...c };
  }
  const trashed = Boolean(c.trashedAt);
  return {
    ...keys.conversation(c.mailboxId, c.id),
    type: "conversation",
    [INDEX_PARTITION_KEYS.gsi1]: activityIndex(trashed ? { kind: "mailboxTrash", mailboxId: c.mailboxId } : { kind: "mailbox", mailboxId: c.mailboxId }).value,
    [INDEX_PARTITION_KEYS.gsi2]: activityIndex(trashed ? { kind: "trash" } : { kind: "all" }).value,
    [INDEX_PARTITION_KEYS.gsi3]: trashed ? `TRASH#${c.status}` : activityIndex({ kind: "status", status: c.status }).value,
    [ACTIVITY_SORT_KEY]: sort,
    ...c,
  };
}

// ---- writes -------------------------------------------------------------------------------------

/**
 * One conditional write. Built by the functions below and applied with `MailStore.transact`, which
 * writes every op or none. `ifAbsent`: the item must not exist. `ifVersion`: its `version` must equal
 * the value. `ifAbsentOrRef`: missing, or an RFC row of kind "ref". `ifStatus`: its `status` must equal,
 * and its `updatedAt` too when given (the copy the write is based on is still the stored one).
 */
export type Condition =
  | { kind: "none" }
  | { kind: "ifAbsent" }
  | { kind: "ifVersion"; version: number }
  | { kind: "ifAbsentOrRef" }
  | { kind: "ifStatus"; status: string; updatedAt?: string };

export interface WriteOp {
  readonly item: Record<string, unknown> & ItemKey;
  readonly condition: Condition;
}

const versionCondition = (expectedVersion: number): Condition =>
  expectedVersion === 0 ? { kind: "ifAbsent" } : { kind: "ifVersion", version: expectedVersion };

/** Writes `next` only if the stored version is still `expectedVersion` (0 = must not exist). */
export function conversationPut(next: ConversationRecord, expectedVersion: number): WriteOp {
  return { item: conversationItem(next) as WriteOp["item"], condition: versionCondition(expectedVersion) };
}

export function auditPut(a: AuditRecord): WriteOp {
  return {
    item: { pk: keys.conversationPartition(a.mailboxId, a.conversationId), sk: `AUDIT#${a.at}#${randomBytes(4).toString("hex")}`, type: "audit", ...a },
    condition: { kind: "none" },
  };
}

export function messagePut(m: MessageRecord): WriteOp {
  return { item: { ...keys.message(m), type: "message", ...m }, condition: { kind: "ifAbsent" } };
}

/**
 * Fails if the RFC Message-ID is already a stored message in this mailbox (duplicate delivery or our
 * own sent copy). Replaces a `ref` row: the message arrived after another message referenced it.
 */
export function rfcIndexPut(mailboxId: string, rfcId: string, conversationId: string, messageId: string): WriteOp {
  return { item: { ...keys.rfcId(mailboxId, rfcId), type: "rfcid", kind: "message", conversationId, messageId }, condition: { kind: "ifAbsentOrRef" } };
}

/** The row `MailStore.rfcRefPut` writes when it does not exist yet. */
export function rfcRefItem(mailboxId: string, rfcId: string, conversationId: string): WriteOp {
  return { item: { ...keys.rfcId(mailboxId, rfcId), type: "rfcid", kind: "ref", conversationId }, condition: { kind: "ifAbsent" } };
}

export function ingestMarkerPut(mailboxId: string, sesMessageId: string, conversationId: string, at: string): WriteOp {
  return { item: { ...keys.ingest(mailboxId, sesMessageId), type: "ingest", conversationId, at }, condition: { kind: "ifAbsent" } };
}

/** `expect` is the status the stored attempt must have, or "absent" for a new attempt. */
/** `readAt`: also require the stored `updatedAt` the caller read, so no other write landed in between. */
export function attemptPut(a: SendAttemptRecord, expect: "absent" | SendAttemptRecord["status"], readAt?: string): WriteOp {
  return {
    item: { ...keys.attempt(a.actorSub, a.requestKey), type: "attempt", ...a },
    condition: expect === "absent" ? { kind: "ifAbsent" } : { kind: "ifStatus", status: expect, ...(readAt ? { updatedAt: readAt } : {}) },
  };
}

export interface ProviderMessageIndex {
  providerMessageId: string;
  actorSub: string;
  requestKey: string;
  mailboxId: string;
  conversationId: string;
  messageId: string;
}

export function providerIndexPut(p: ProviderMessageIndex): WriteOp {
  return { item: { ...keys.provider(p.providerMessageId), type: "sesmsg", ...p }, condition: { kind: "none" } };
}

export function outboxPut(p: OutboxPointer): WriteOp {
  return { item: { ...keys.outbox(p.messageId), type: "outbox", ...p }, condition: { kind: "none" } };
}

export function signaturePut(sig: SignatureRecord): WriteOp {
  return { item: { ...keys.signature(sig.sub, sig.id), type: "signature", ...sig }, condition: { kind: "none" } };
}

/** The member's signature-set version becomes `next`, only if it is still `next - 1` (0 = never written). */
export function signatureVersionPut(sub: string, next: number): WriteOp {
  return { item: { ...keys.signatureVersion(sub), type: "sigver", version: next }, condition: versionCondition(next - 1) };
}

export function templatePut(t: TemplateRecord, expectedVersion: number): WriteOp {
  return { item: { ...keys.template(t.id), type: "template", ...t }, condition: versionCondition(expectedVersion) };
}

export function profilePut(p: ProfileRecord, expectedVersion: number): WriteOp {
  return { item: { ...keys.profile(p.sub), type: "profile", ...p }, condition: versionCondition(expectedVersion) };
}

/** Fails once the starter templates were added, even if every one of them was deleted since. */
export function starterTemplatesMarkerPut(at: string, count: number): WriteOp {
  return { item: { ...keys.starterTemplatesMarker, type: "seed", at, count }, condition: { kind: "ifAbsent" } };
}

/**
 * Thrown when a conditional write loses a race; callers re-read and decide. `reasons` has one entry
 * per op of the transaction, in order: "ConditionalCheckFailed" for each op whose condition failed,
 * "None" for the others (DynamoDB's cancellation reasons).
 */
export class ConditionFailed extends Error {
  constructor(readonly reasons: (string | undefined)[] = []) {
    super("Condition failed");
  }
}

/** DynamoDB's rule for one transaction: at most 100 ops, each on a different item. */
export const MAX_TRANSACT_OPS = 100;

// ---- the contract -------------------------------------------------------------------------------

export interface MailStore {
  /** Applies every op or none. Throws `ConditionFailed` when a condition fails. */
  transact(ops: WriteOp[]): Promise<void>;
  /**
   * Remembers that a message in `conversationId` referenced `rfcId` (In-Reply-To or References), so a
   * later message referring to the same ID joins it. Never replaces an existing row.
   */
  rfcRefPut(mailboxId: string, rfcId: string, conversationId: string): Promise<void>;

  getConversation(mailboxId: string, id: string): Promise<ConversationRecord | undefined>;
  /** `rowKeys`: the keys of every row in the conversation's partition except the conversation row itself. */
  getConversationWithItems(
    mailboxId: string,
    id: string,
  ): Promise<{ conversation: ConversationRecord; messages: MessageRecord[]; audit: AuditRecord[]; rowKeys: ItemKey[] } | undefined>;
  /**
   * Up to `limit` conversations of one partition, newest activity first, with `activityKey` below
   * `before` (from the top when undefined). `exhausted`: nothing older remains.
   */
  queryActivity(partition: ActivityPartition, before: string | undefined, limit: number): Promise<{ items: ConversationRecord[]; exhausted: boolean }>;
  /** `ref`: only referenced so far; `message`: a stored message (`messageId`) has this Message-ID. */
  findConversationByRfcId(mailboxId: string, rfcId: string): Promise<{ conversationId: string; kind: "message" | "ref"; messageId?: string } | undefined>;
  getIngestMarker(mailboxId: string, sesMessageId: string): Promise<{ conversationId: string } | undefined>;
  /**
   * Brings a recorded outbound message up to date with what SES reported about it, only while its stored
   * status is missing or one of `replaces` (the statuses earlier than `status`), or is `status` itself with
   * another provider message ID. One conditional write, so a slower event can never move the status
   * back. Returns false, changing nothing, when the condition fails or the message does not exist.
   */
  settleMessage(
    m: Pick<MessageRecord, "mailboxId" | "conversationId" | "date" | "id">,
    status: SendStatus,
    providerMessageId: string,
    rfcMessageId: string,
    replaces: SendStatus[],
  ): Promise<boolean>;
  /**
   * Clears `unread` without changing the version, only while the version is still `version` (the one
   * the reader was shown); a no-op when already read, changed since, or missing.
   */
  markRead(mailboxId: string, id: string, version: number): Promise<void>;
  /** Deletes these rows; a missing row is fine. */
  deleteItems(keys: ItemKey[]): Promise<void>;
  /** Deletes an RFC Message-ID row only while it still points at `conversationId`. */
  deleteRfcIdIf(mailboxId: string, rfcId: string, conversationId: string): Promise<void>;

  getOutbox(messageId: string): Promise<OutboxPointer | undefined>;
  /** Conditional attempt write; returns false when the stored attempt is not in the expected state. */
  putAttemptIf(a: SendAttemptRecord, expect: "absent" | SendAttemptRecord["status"], readAt?: string): Promise<boolean>;
  getAttempt(sub: string, key: string): Promise<SendAttemptRecord | undefined>;
  getProviderIndex(providerMessageId: string): Promise<ProviderMessageIndex | undefined>;

  /** Atomically counts one use; returns false (and counts nothing) when the window is full. */
  consumeQuota(scope: string, window: string, limit: number, ttlEpochSeconds: number): Promise<boolean>;
  /** Gives one use back; never goes below zero. */
  releaseQuota(scope: string, window: string): Promise<void>;

  putQuarantine(q: QuarantineRecord): Promise<void>;

  listSignatures(sub: string): Promise<SignatureRecord[]>;
  /** The member's signature-set version (`signatureVersionPut`); 0 before their first signature write. */
  getSignatureVersion(sub: string): Promise<number>;
  /** Deletes the caller's own signature; false when it does not exist. */
  deleteSignature(sub: string, id: string): Promise<boolean>;

  listTemplates(): Promise<TemplateRecord[]>;
  getTemplate(id: string): Promise<TemplateRecord | undefined>;
  /** Writes `t` only if the stored version is still `expectedVersion` (0 = must not exist). */
  putTemplate(t: TemplateRecord, expectedVersion: number): Promise<boolean>;
  deleteTemplate(id: string, expectedVersion: number): Promise<boolean>;
  hasStarterTemplatesMarker(): Promise<boolean>;

  getProfile(sub: string): Promise<ProfileRecord | undefined>;
  listProfiles(): Promise<ProfileRecord[]>;
  /** Writes `p` only if the stored version is still `expectedVersion` (0 = must not exist). */
  putProfile(p: ProfileRecord, expectedVersion: number): Promise<boolean>;
}
