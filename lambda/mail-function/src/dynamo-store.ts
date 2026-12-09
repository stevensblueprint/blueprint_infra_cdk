import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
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

type TransactItem = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];
type ConditionParams = Pick<NonNullable<TransactItem["Put"]>, "ConditionExpression" | "ExpressionAttributeNames" | "ExpressionAttributeValues">;

/** The DynamoDB form of a `Condition`. */
function conditionParams(c: Condition): ConditionParams {
  switch (c.kind) {
    case "none":
      return {};
    case "ifAbsent":
      return { ConditionExpression: "attribute_not_exists(pk)" };
    case "ifVersion":
      return { ConditionExpression: "version = :v", ExpressionAttributeValues: { ":v": c.version } };
    case "ifAbsentOrRef":
      return { ConditionExpression: "attribute_not_exists(pk) OR #k = :ref", ExpressionAttributeNames: { "#k": "kind" }, ExpressionAttributeValues: { ":ref": "ref" } };
    case "ifStatus":
      return { ConditionExpression: "#s = :e", ExpressionAttributeNames: { "#s": "status" }, ExpressionAttributeValues: { ":e": c.status } };
  }
}

const isConditionFailure = (err: unknown) => (err as { name?: string }).name === "ConditionalCheckFailedException";

export class DynamoMailStore implements MailStore {
  readonly doc: DynamoDBDocumentClient;

  constructor(
    private readonly table: string,
    client: DynamoDBClient = new DynamoDBClient({}),
  ) {
    this.doc = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  }

  private async get(key: ItemKey): Promise<Record<string, unknown> | undefined> {
    const out = await this.doc.send(new GetCommand({ TableName: this.table, Key: key, ConsistentRead: true }));
    return out.Item;
  }

  /** Every item of a partition in sort-key order. */
  private async queryPartition(pk: string): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const out = await this.doc.send(
        new QueryCommand({ TableName: this.table, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": pk }, ConsistentRead: true, ExclusiveStartKey: start }),
      );
      items.push(...(out.Items ?? []));
      start = out.LastEvaluatedKey;
    } while (start);
    return items;
  }

  /** One conditional Put outside a transaction; throws `ConditionFailed` like `transact`. */
  private async putOne(op: WriteOp): Promise<void> {
    try {
      await this.doc.send(new PutCommand({ TableName: this.table, Item: op.item, ...conditionParams(op.condition) }));
    } catch (err) {
      if (isConditionFailure(err)) throw new ConditionFailed(["ConditionalCheckFailed"]);
      throw err;
    }
  }

  async transact(ops: WriteOp[]): Promise<void> {
    try {
      await this.doc.send(
        new TransactWriteCommand({ TransactItems: ops.map((op) => ({ Put: { TableName: this.table, Item: op.item, ...conditionParams(op.condition) } })) }),
      );
    } catch (err) {
      const e = err as { name?: string; CancellationReasons?: { Code?: string }[] };
      if (e.name === "TransactionCanceledException") {
        const reasons = (e.CancellationReasons ?? []).map((r) => r.Code);
        if (reasons.some((r) => r === "ConditionalCheckFailed")) throw new ConditionFailed(reasons);
      }
      throw err;
    }
  }

  async rfcRefPut(mailboxId: string, rfcId: string, conversationId: string): Promise<void> {
    await this.putOne(rfcRefItem(mailboxId, rfcId, conversationId)).catch((err: unknown) => {
      if (!(err instanceof ConditionFailed)) throw err;
    });
  }

  // ---- conversations --------------------------------------------------------------------------

  async getConversation(mailboxId: string, id: string): Promise<ConversationRecord | undefined> {
    return recordOf<ConversationRecord>(await this.get(keys.conversation(mailboxId, id)));
  }

  async getConversationWithItems(mailboxId: string, id: string) {
    let conversation: ConversationRecord | undefined;
    const messages: MessageRecord[] = [];
    const audit: AuditRecord[] = [];
    const rowKeys: ItemKey[] = [];
    for (const item of await this.queryPartition(keys.conversationPartition(mailboxId, id))) {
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
    const { index, attribute, value } = activityIndex(partition);
    const out = await this.doc.send(
      new QueryCommand({
        TableName: this.table,
        IndexName: index,
        KeyConditionExpression: before ? "#p = :p AND #s < :b" : "#p = :p",
        ExpressionAttributeNames: before ? { "#p": attribute, "#s": ACTIVITY_SORT_KEY } : { "#p": attribute },
        ExpressionAttributeValues: before ? { ":p": value, ":b": before } : { ":p": value },
        ScanIndexForward: false,
        Limit: limit,
      }),
    );
    const items = (out.Items ?? []).map((i) => recordOf<ConversationRecord>(i)!);
    return { items, exhausted: !out.LastEvaluatedKey || items.length === 0 };
  }

  async findConversationByRfcId(mailboxId: string, rfcId: string): Promise<{ conversationId: string; kind: "message" | "ref"; messageId?: string } | undefined> {
    const item = await this.get(keys.rfcId(mailboxId, rfcId));
    if (!item || typeof item.conversationId !== "string") return undefined;
    if (item.kind === "ref") return { conversationId: item.conversationId, kind: "ref" };
    return { conversationId: item.conversationId, kind: "message", ...(typeof item.messageId === "string" ? { messageId: item.messageId } : {}) };
  }

  async getIngestMarker(mailboxId: string, sesMessageId: string): Promise<{ conversationId: string } | undefined> {
    const item = await this.get(keys.ingest(mailboxId, sesMessageId));
    return item ? { conversationId: item.conversationId as string } : undefined;
  }

  async settleMessage(
    m: Pick<MessageRecord, "mailboxId" | "conversationId" | "date" | "id">,
    status: SendStatus,
    providerMessageId: string,
    rfcMessageId: string,
    replaces: SendStatus[],
  ): Promise<boolean> {
    const earlier = Object.fromEntries(replaces.map((r, i) => [`:e${i}`, r]));
    const anyEarlier = replaces.length ? ` OR sendStatus IN (${Object.keys(earlier).join(", ")})` : "";
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: keys.message(m),
          UpdateExpression: "SET sendStatus = :s, providerMessageId = :p, rfcMessageId = :r",
          ConditionExpression: `attribute_exists(pk) AND (attribute_not_exists(sendStatus)${anyEarlier} OR (sendStatus = :s AND providerMessageId <> :p))`,
          ExpressionAttributeValues: { ":s": status, ":p": providerMessageId, ":r": rfcMessageId, ...earlier },
        }),
      );
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }

  async markRead(mailboxId: string, id: string, version: number): Promise<void> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: keys.conversation(mailboxId, id),
          UpdateExpression: "SET unread = :f",
          ConditionExpression: "attribute_exists(pk) AND unread = :t AND version = :v",
          ExpressionAttributeValues: { ":f": false, ":t": true, ":v": version },
        }),
      );
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }
  }

  async deleteTrashedConversation(mailboxId: string, id: string, version: number): Promise<boolean> {
    try {
      await this.doc.send(
        new DeleteCommand({
          TableName: this.table,
          Key: keys.conversation(mailboxId, id),
          ConditionExpression: "attribute_exists(trashedAt) AND version = :v",
          ExpressionAttributeValues: { ":v": version },
        }),
      );
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }

  async deleteItems(itemKeys: ItemKey[]): Promise<void> {
    // One request per row keeps this simple; a purge deletes a few dozen rows a day at most.
    for (const key of itemKeys) await this.doc.send(new DeleteCommand({ TableName: this.table, Key: key }));
  }

  async deleteRfcIdIf(mailboxId: string, rfcId: string, conversationId: string): Promise<void> {
    try {
      await this.doc.send(
        new DeleteCommand({
          TableName: this.table,
          Key: keys.rfcId(mailboxId, rfcId),
          ConditionExpression: "conversationId = :c",
          ExpressionAttributeValues: { ":c": conversationId },
        }),
      );
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }
  }

  // ---- send attempts --------------------------------------------------------------------------

  async getOutbox(messageId: string): Promise<OutboxPointer | undefined> {
    return recordOf<OutboxPointer>(await this.get(keys.outbox(messageId)));
  }

  async putAttemptIf(a: SendAttemptRecord, expect: "absent" | SendAttemptRecord["status"]): Promise<boolean> {
    try {
      await this.transact([attemptPut(a, expect)]);
      return true;
    } catch (err) {
      if (err instanceof ConditionFailed) return false;
      throw err;
    }
  }

  async getAttempt(sub: string, key: string): Promise<SendAttemptRecord | undefined> {
    return recordOf<SendAttemptRecord>(await this.get(keys.attempt(sub, key)));
  }

  async getProviderIndex(providerMessageId: string): Promise<ProviderMessageIndex | undefined> {
    return recordOf<ProviderMessageIndex>(await this.get(keys.provider(providerMessageId)));
  }

  // ---- quotas ---------------------------------------------------------------------------------

  async consumeQuota(scope: string, window: string, limit: number, ttlEpochSeconds: number): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: keys.quota(scope, window),
          UpdateExpression: "ADD used :one SET #ttl = :ttl",
          ConditionExpression: "attribute_not_exists(used) OR used < :limit",
          ExpressionAttributeNames: { "#ttl": "ttl" },
          ExpressionAttributeValues: { ":one": 1, ":limit": limit, ":ttl": ttlEpochSeconds },
        }),
      );
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }

  async releaseQuota(scope: string, window: string): Promise<void> {
    await this.doc
      .send(
        new UpdateCommand({
          TableName: this.table,
          Key: keys.quota(scope, window),
          UpdateExpression: "ADD used :minus",
          ConditionExpression: "used > :zero",
          ExpressionAttributeValues: { ":minus": -1, ":zero": 0 },
        }),
      )
      .catch((err: unknown) => {
        if (!isConditionFailure(err)) throw err;
      });
  }

  // ---- quarantine ------------------------------------------------------------------------------

  async putQuarantine(q: QuarantineRecord): Promise<void> {
    await this.doc.send(new PutCommand({ TableName: this.table, Item: { ...keys.quarantine(q.sesMessageId), type: "quarantine", ...q } }));
  }

  // ---- signatures (per member) and templates (team-wide) ---------------------------------------

  async listSignatures(sub: string): Promise<SignatureRecord[]> {
    return (await this.queryPartition(keys.signaturePartition(sub))).map((i) => recordOf<SignatureRecord>(i)!);
  }

  async getSignatureVersion(sub: string): Promise<number> {
    return ((await this.get(keys.signatureVersion(sub)))?.version as number | undefined) ?? 0;
  }

  async deleteSignature(sub: string, id: string): Promise<boolean> {
    try {
      await this.doc.send(new DeleteCommand({ TableName: this.table, Key: keys.signature(sub, id), ConditionExpression: "attribute_exists(pk)" }));
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }

  async listTemplates(): Promise<TemplateRecord[]> {
    return (await this.queryPartition(keys.templatePartition)).map((i) => recordOf<TemplateRecord>(i)!);
  }

  async getTemplate(id: string): Promise<TemplateRecord | undefined> {
    return recordOf<TemplateRecord>(await this.get(keys.template(id)));
  }

  async putTemplate(t: TemplateRecord, expectedVersion: number): Promise<boolean> {
    try {
      await this.putOne(templatePut(t, expectedVersion));
      return true;
    } catch (err) {
      if (err instanceof ConditionFailed) return false;
      throw err;
    }
  }

  async deleteTemplate(id: string, expectedVersion: number): Promise<boolean> {
    try {
      await this.doc.send(
        new DeleteCommand({ TableName: this.table, Key: keys.template(id), ConditionExpression: "version = :v", ExpressionAttributeValues: { ":v": expectedVersion } }),
      );
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }

  async hasStarterTemplatesMarker(): Promise<boolean> {
    return (await this.get(keys.starterTemplatesMarker)) !== undefined;
  }

  // ---- member profiles -------------------------------------------------------------------------

  async getProfile(sub: string): Promise<ProfileRecord | undefined> {
    return recordOf<ProfileRecord>(await this.get(keys.profile(sub)));
  }

  async listProfiles(): Promise<ProfileRecord[]> {
    return (await this.queryPartition(keys.profilePartition)).map((i) => recordOf<ProfileRecord>(i)!);
  }

  async putProfile(p: ProfileRecord, expectedVersion: number): Promise<boolean> {
    try {
      await this.putOne(profilePut(p, expectedVersion));
      return true;
    } catch (err) {
      if (err instanceof ConditionFailed) return false;
      throw err;
    }
  }
}
