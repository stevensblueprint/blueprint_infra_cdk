import type { SendStatus } from "./api-types.js";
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
import {
  ACTIVITY_SORT_KEY,
  activityIndex,
  attemptPut,
  ConditionFailed,
  keys,
  MAX_TRANSACT_OPS,
  profilePut,
  recordOf,
  rfcRefItem,
  templatePut,
  type ActivityPartition,
  type Condition,
  type ItemKey,
  type MailStore,
  type ProviderMessageIndex,
  type WriteOp,
} from "./store.js";

type Item = Record<string, unknown>;

/** The error names DynamoDB uses, so callers that inspect `name` behave the same with either store. */
class StoreError extends Error {
  constructor(
    override readonly name: "ValidationException" | "ConditionalCheckFailedException",
    message: string,
  ) {
    super(message);
  }
}

/** DynamoDB orders string keys by their UTF-8 bytes. */
const compareKeys = (a: string, b: string) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

/** A stored copy, as the DocumentClient with `removeUndefinedValues` would write it. */
function copy<T>(value: T): T {
  if (Array.isArray(value)) return value.filter((v) => v !== undefined).map(copy) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, copy(v)])) as T;
  }
  return value;
}

function holds(c: Condition, existing: Item | undefined): boolean {
  switch (c.kind) {
    case "none":
      return true;
    case "ifAbsent":
      return !existing;
    case "ifVersion":
      return existing?.version === c.version;
    case "ifAbsentOrRef":
      return !existing || existing.kind === "ref";
    case "ifStatus":
      return existing?.status === c.status;
  }
}

/**
 * A `MailStore` kept in process memory, for tests and `npm run dev` without Java. It keeps the same
 * items under the same keys as `DynamoMailStore` and follows DynamoDB's rules for conditions,
 * transactions (all or nothing, at most 100 ops, one op per item) and index ordering. Every call
 * finishes its check-and-write without awaiting in between, so concurrent callers race exactly as
 * conditional writes do. Not for production: nothing survives the process.
 */
export class MemoryMailStore implements MailStore {
  private readonly partitions = new Map<string, Map<string, Item>>();

  private read(key: ItemKey): Item | undefined {
    const item = this.partitions.get(key.pk)?.get(key.sk);
    return item ? copy(item) : undefined;
  }

  private write(item: Item & ItemKey): void {
    let partition = this.partitions.get(item.pk);
    if (!partition) this.partitions.set(item.pk, (partition = new Map()));
    partition.set(item.sk, copy(item));
  }

  private remove(key: ItemKey): void {
    const partition = this.partitions.get(key.pk);
    partition?.delete(key.sk);
    if (partition?.size === 0) this.partitions.delete(key.pk);
  }

  /** Every item of a partition in sort-key order. */
  private partition(pk: string): Item[] {
    const partition = this.partitions.get(pk);
    if (!partition) return [];
    return [...partition.entries()].sort(([a], [b]) => compareKeys(a, b)).map(([, item]) => copy(item));
  }

  /** Applies `op` if its condition holds; throws as DynamoDB does for a single conditional Put. */
  private putOne(op: WriteOp): void {
    if (!holds(op.condition, this.read(op.item))) throw new ConditionFailed(["ConditionalCheckFailed"]);
    this.write(op.item);
  }

  async transact(ops: WriteOp[]): Promise<void> {
    if (ops.length === 0 || ops.length > MAX_TRANSACT_OPS) {
      throw new StoreError("ValidationException", `A transaction takes 1 to ${MAX_TRANSACT_OPS} operations.`);
    }
    const targets = new Set(ops.map((op) => JSON.stringify([op.item.pk, op.item.sk])));
    if (targets.size !== ops.length) {
      throw new StoreError("ValidationException", "Transaction request cannot include multiple operations on one item");
    }
    const reasons = ops.map((op) => (holds(op.condition, this.read(op.item)) ? "None" : "ConditionalCheckFailed"));
    if (reasons.includes("ConditionalCheckFailed")) throw new ConditionFailed(reasons);
    for (const op of ops) this.write(op.item);
  }

  async rfcRefPut(mailboxId: string, rfcId: string, conversationId: string): Promise<void> {
    try {
      this.putOne(rfcRefItem(mailboxId, rfcId, conversationId));
    } catch (err) {
      if (!(err instanceof ConditionFailed)) throw err;
    }
  }

  // ---- conversations --------------------------------------------------------------------------

  async getConversation(mailboxId: string, id: string): Promise<ConversationRecord | undefined> {
    return recordOf<ConversationRecord>(this.read(keys.conversation(mailboxId, id)));
  }

  async getConversationWithItems(mailboxId: string, id: string) {
    let conversation: ConversationRecord | undefined;
    const messages: MessageRecord[] = [];
    const audit: AuditRecord[] = [];
    const rowKeys: ItemKey[] = [];
    for (const item of this.partition(keys.conversationPartition(mailboxId, id))) {
      if (item.type === "conversation") {
        conversation = recordOf<ConversationRecord>(item);
        continue;
      }
      rowKeys.push({ pk: item.pk as string, sk: item.sk as string });
      if (item.type === "message") messages.push(recordOf<MessageRecord>(item)!);
      else if (item.type === "audit") audit.push(recordOf<AuditRecord>(item)!);
    }
    return conversation ? { conversation, messages, audit, rowKeys } : undefined;
  }

  async queryActivity(partition: ActivityPartition, before: string | undefined, limit: number): Promise<{ items: ConversationRecord[]; exhausted: boolean }> {
    const { attribute, value } = activityIndex(partition);
    const hits: Item[] = [];
    for (const p of this.partitions.values()) {
      for (const item of p.values()) {
        const sort = item[ACTIVITY_SORT_KEY];
        if (item[attribute] !== value || typeof sort !== "string") continue;
        if (before !== undefined && compareKeys(sort, before) >= 0) continue;
        hits.push(item);
      }
    }
    hits.sort((a, b) => compareKeys(b[ACTIVITY_SORT_KEY] as string, a[ACTIVITY_SORT_KEY] as string));
    const items = hits.slice(0, limit).map((i) => recordOf<ConversationRecord>(copy(i))!);
    // Like DynamoDB, a page that reaches `limit` reports more even when nothing older remains.
    return { items, exhausted: items.length < limit };
  }

  async findConversationByRfcId(mailboxId: string, rfcId: string): Promise<{ conversationId: string; kind: "message" | "ref"; messageId?: string } | undefined> {
    const item = this.read(keys.rfcId(mailboxId, rfcId));
    if (!item || typeof item.conversationId !== "string") return undefined;
    if (item.kind === "ref") return { conversationId: item.conversationId, kind: "ref" };
    return { conversationId: item.conversationId, kind: "message", ...(typeof item.messageId === "string" ? { messageId: item.messageId } : {}) };
  }

  async getIngestMarker(mailboxId: string, sesMessageId: string): Promise<{ conversationId: string } | undefined> {
    const item = this.read(keys.ingest(mailboxId, sesMessageId));
    return item ? { conversationId: item.conversationId as string } : undefined;
  }

  async settleMessage(
    m: Pick<MessageRecord, "mailboxId" | "conversationId" | "date" | "id">,
    status: SendStatus,
    providerMessageId: string,
    rfcMessageId: string,
    replaces: SendStatus[],
  ): Promise<boolean> {
    const key = keys.message(m);
    const item = this.read(key);
    if (!item) return false;
    const stored = item.sendStatus as SendStatus | undefined;
    const later = stored === undefined || replaces.includes(stored) || (stored === status && item.providerMessageId !== providerMessageId);
    if (!later) return false;
    this.write({ ...item, ...key, sendStatus: status, providerMessageId, rfcMessageId });
    return true;
  }

  async markRead(mailboxId: string, id: string, version: number): Promise<void> {
    const key = keys.conversation(mailboxId, id);
    const item = this.read(key);
    if (item?.unread === true && item.version === version) this.write({ ...item, ...key, unread: false });
  }

  async deleteTrashedConversation(mailboxId: string, id: string, version: number): Promise<boolean> {
    const key = keys.conversation(mailboxId, id);
    const item = this.read(key);
    if (!item || item.trashedAt === undefined || item.version !== version) return false;
    this.remove(key);
    return true;
  }

  async deleteItems(itemKeys: ItemKey[]): Promise<void> {
    for (const key of itemKeys) this.remove(key);
  }

  async deleteRfcIdIf(mailboxId: string, rfcId: string, conversationId: string): Promise<void> {
    const key = keys.rfcId(mailboxId, rfcId);
    if (this.read(key)?.conversationId === conversationId) this.remove(key);
  }

  // ---- send attempts --------------------------------------------------------------------------

  async getOutbox(messageId: string): Promise<OutboxPointer | undefined> {
    return recordOf<OutboxPointer>(this.read(keys.outbox(messageId)));
  }

  async putAttemptIf(a: SendAttemptRecord, expect: "absent" | SendAttemptRecord["status"]): Promise<boolean> {
    try {
      this.putOne(attemptPut(a, expect));
      return true;
    } catch (err) {
      if (err instanceof ConditionFailed) return false;
      throw err;
    }
  }

  async getAttempt(sub: string, key: string): Promise<SendAttemptRecord | undefined> {
    return recordOf<SendAttemptRecord>(this.read(keys.attempt(sub, key)));
  }

  async getProviderIndex(providerMessageId: string): Promise<ProviderMessageIndex | undefined> {
    return recordOf<ProviderMessageIndex>(this.read(keys.provider(providerMessageId)));
  }

  // ---- quotas ---------------------------------------------------------------------------------

  async consumeQuota(scope: string, window: string, limit: number, ttlEpochSeconds: number): Promise<boolean> {
    const key = keys.quota(scope, window);
    const item = this.read(key);
    const used = item?.used as number | undefined;
    if (used !== undefined && !(used < limit)) return false;
    this.write({ ...item, ...key, used: (used ?? 0) + 1, ttl: ttlEpochSeconds });
    return true;
  }

  async releaseQuota(scope: string, window: string): Promise<void> {
    const key = keys.quota(scope, window);
    const item = this.read(key);
    const used = item?.used as number | undefined;
    if (used !== undefined && used > 0) this.write({ ...item, ...key, used: used - 1 });
  }

  // ---- quarantine ------------------------------------------------------------------------------

  async putQuarantine(q: QuarantineRecord): Promise<void> {
    this.write({ ...keys.quarantine(q.sesMessageId), type: "quarantine", ...q });
  }

  // ---- signatures (per member) and templates (team-wide) ---------------------------------------

  async listSignatures(sub: string): Promise<SignatureRecord[]> {
    return this.partition(keys.signaturePartition(sub)).map((i) => recordOf<SignatureRecord>(i)!);
  }

  async getSignatureVersion(sub: string): Promise<number> {
    return (this.read(keys.signatureVersion(sub))?.version as number | undefined) ?? 0;
  }

  async deleteSignature(sub: string, id: string): Promise<boolean> {
    const key = keys.signature(sub, id);
    if (!this.read(key)) return false;
    this.remove(key);
    return true;
  }

  async listTemplates(): Promise<TemplateRecord[]> {
    return this.partition(keys.templatePartition).map((i) => recordOf<TemplateRecord>(i)!);
  }

  async getTemplate(id: string): Promise<TemplateRecord | undefined> {
    return recordOf<TemplateRecord>(this.read(keys.template(id)));
  }

  async putTemplate(t: TemplateRecord, expectedVersion: number): Promise<boolean> {
    try {
      this.putOne(templatePut(t, expectedVersion));
      return true;
    } catch (err) {
      if (err instanceof ConditionFailed) return false;
      throw err;
    }
  }

  async deleteTemplate(id: string, expectedVersion: number): Promise<boolean> {
    const key = keys.template(id);
    if (this.read(key)?.version !== expectedVersion) return false;
    this.remove(key);
    return true;
  }

  async hasStarterTemplatesMarker(): Promise<boolean> {
    return this.read(keys.starterTemplatesMarker) !== undefined;
  }

  // ---- member profiles -------------------------------------------------------------------------

  async getProfile(sub: string): Promise<ProfileRecord | undefined> {
    return recordOf<ProfileRecord>(this.read(keys.profile(sub)));
  }

  async listProfiles(): Promise<ProfileRecord[]> {
    return this.partition(keys.profilePartition).map((i) => recordOf<ProfileRecord>(i)!);
  }

  async putProfile(p: ProfileRecord, expectedVersion: number): Promise<boolean> {
    try {
      this.putOne(profilePut(p, expectedVersion));
      return true;
    } catch (err) {
      if (err instanceof ConditionFailed) return false;
      throw err;
    }
  }
}
