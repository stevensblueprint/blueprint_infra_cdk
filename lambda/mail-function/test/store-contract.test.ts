/**
 * The MailStore contract. Runs once per implementation (Vitest projects "memory" and "dynamodb"), so
 * the in-memory store cannot drift from DynamoDB's conditional-write, transaction and index behaviour.
 */
import { afterAll, describe, expect, it } from "vitest";
import type { AuditRecord, ConversationRecord, MessageRecord, ProfileRecord, SendAttemptRecord, SignatureRecord, TemplateRecord } from "../src/domain.js";
import {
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
  starterTemplatesMarkerPut,
  templatePut,
  type ActivityPartition,
  type MailStore,
} from "../src/store.js";
import { makeStore, stopDynamo } from "./harness.js";

afterAll(() => stopDynamo());

const KEY_ATTRIBUTES = ["pk", "sk", "type", "ttl", "gsi1pk", "gsi2pk", "gsi3pk", "activityKey"];

function conversation(over: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    mailboxId: "hello",
    id: "000000001aaaaaaaaaaaa",
    subject: "Volunteer day",
    participants: [{ address: "pat@partner.example.org", name: "Pat Lee" }],
    snippet: "Hello",
    lastActivityAt: "2026-12-01T10:00:00.000Z",
    lastDirection: "inbound",
    messageCount: 1,
    status: "needs_response",
    unread: true,
    version: 1,
    flags: [],
    searchText: "volunteer day pat@partner.example.org",
    createdAt: "2026-12-01T10:00:00.000Z",
    ...over,
  };
}

function message(over: Partial<MessageRecord> = {}): MessageRecord {
  return {
    mailboxId: "hello",
    conversationId: "000000001aaaaaaaaaaaa",
    id: "000000001bbbbbbbbbbbb",
    direction: "outbound",
    providerMessageId: "unknown:req",
    rfcMessageId: "<local-1@example.org>",
    references: [],
    from: { address: "hello@example.org" },
    replyTo: [],
    to: [{ address: "pat@partner.example.org" }],
    cc: [],
    subject: "Re: Volunteer day",
    date: "2026-12-01T11:00:00.000Z",
    snippet: "Thanks",
    attachments: [],
    flags: [],
    raw: { bucket: "app", key: "raw/1" },
    body: { bucket: "app", key: "bodies/1" },
    sendStatus: "unknown",
    ...over,
  };
}

function attempt(over: Partial<SendAttemptRecord> = {}): SendAttemptRecord {
  return {
    requestKey: "7d0c1f8e-1111-4222-8333-944455556666",
    actorSub: "sub-alice",
    actorName: "Alice Ng",
    mailboxId: "hello",
    conversationId: "000000001aaaaaaaaaaaa",
    kind: "reply",
    payloadHash: "abc",
    recipients: ["pat@partner.example.org"],
    status: "pending",
    createdAt: "2026-12-01T11:00:00.000Z",
    updatedAt: "2026-12-01T11:00:00.000Z",
    ...over,
  };
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e,
  );
}

async function ids(store: MailStore, ...args: Parameters<MailStore["queryActivity"]>) {
  const page = await store.queryActivity(...args);
  return page.items.map((c) => `${c.mailboxId}/${c.id}`);
}

describe("conversations and transactions", () => {
  it("writes a conversation only at the expected version (0 = must not exist)", async () => {
    const store = await makeStore();
    const v1 = conversation();
    await store.transact([conversationPut(v1, 0)]);
    expect(await rejection(store.transact([conversationPut(v1, 0)]))).toBeInstanceOf(ConditionFailed);
    await store.transact([conversationPut({ ...v1, version: 2, subject: "Changed" }, 1)]);
    const stale = await rejection(store.transact([conversationPut({ ...v1, version: 2 }, 1)]));
    expect((stale as ConditionFailed).reasons).toEqual(["ConditionalCheckFailed"]);
    expect(await store.getConversation("hello", v1.id)).toEqual({ ...v1, version: 2, subject: "Changed" });
    expect(await store.getConversation("npo", v1.id)).toBeUndefined();
  });

  it("applies all ops or none, reporting the failed op by position", async () => {
    const store = await makeStore();
    const c = conversation();
    await store.transact([conversationPut(c, 0)]);
    const m = message();
    const err = await rejection(store.transact([messagePut(m), conversationPut({ ...c, version: 3 }, 2), rfcIndexPut("hello", m.rfcMessageId, c.id, m.id)]));
    expect((err as ConditionFailed).reasons).toEqual(["None", "ConditionalCheckFailed", "None"]);
    const after = await store.getConversationWithItems("hello", c.id);
    expect(after!.messages).toEqual([]);
    expect(await store.findConversationByRfcId("hello", m.rfcMessageId)).toBeUndefined();
  });

  it("refuses two ops on one item in a transaction, writing nothing", async () => {
    const store = await makeStore();
    const c = conversation();
    const err = await rejection(store.transact([conversationPut(c, 0), conversationPut({ ...c, subject: "Twice" }, 0)]));
    // DynamoDB documents a ValidationException (the memory store throws that); DynamoDB Local cancels
    // the transaction instead. Either way the request fails and writes nothing.
    expect(err).toBeInstanceOf(Error);
    expect(await store.getConversation("hello", c.id)).toBeUndefined();
  });

  it("returns records without key attributes or undefined fields, and the conversation's messages and audit", async () => {
    const store = await makeStore();
    const c = { ...conversation(), lastOutboundAt: undefined };
    const audit: AuditRecord = { mailboxId: "hello", conversationId: c.id, at: "2026-12-01T10:00:01.000Z", actor: { sub: "system", name: "Blueprint Mail" }, action: "ingested", detail: "From pat@partner.example.org" };
    await store.transact([conversationPut(c, 0), messagePut(message()), auditPut(audit)]);
    const got = await store.getConversation("hello", c.id);
    expect(Object.keys(got!).filter((k) => KEY_ATTRIBUTES.includes(k))).toEqual([]);
    expect("lastOutboundAt" in got!).toBe(false);
    const all = await store.getConversationWithItems("hello", c.id);
    const { rowKeys, ...records } = all!;
    expect(records).toEqual({ conversation: got, messages: [message()], audit: [audit] });
    // Every row but the conversation row: the message and the history entry.
    expect(rowKeys.map((k) => [k.pk, k.sk.split("#")[0]]).sort()).toEqual([
      [`CONV#hello#${c.id}`, "AUDIT"],
      [`CONV#hello#${c.id}`, "MSG"],
    ]);
    expect(await store.getConversationWithItems("hello", "000000009zzzzzzzzzzzz")).toBeUndefined();
  });

  it("keeps trashed conversations in the trash partitions only, and a purge tombstone only in the purging list until it is done", async () => {
    const store = await makeStore();
    const c = conversation();
    await store.transact([conversationPut(c, 0)]);
    const t = { ...c, version: c.version + 1, trashedAt: "2026-12-02T10:00:00.000Z" };
    await store.transact([conversationPut(t, c.version)]);
    expect(await ids(store, { kind: "all" }, undefined, 10)).toEqual([]);
    expect(await ids(store, { kind: "mailbox", mailboxId: "hello" }, undefined, 10)).toEqual([]);
    expect(await ids(store, { kind: "status", status: c.status }, undefined, 10)).toEqual([]);
    expect(await ids(store, { kind: "trash" }, undefined, 10)).toEqual([`hello/${c.id}`]);
    expect(await ids(store, { kind: "mailboxTrash", mailboxId: "hello" }, undefined, 10)).toEqual([`hello/${c.id}`]);
    expect(await ids(store, { kind: "mailboxTrash", mailboxId: "npo" }, undefined, 10)).toEqual([]);
    const tomb = { ...t, version: t.version + 1, purgedAt: "2027-01-02T08:00:00.000Z" };
    await store.transact([conversationPut(tomb, t.version)]);
    const everyView: ActivityPartition[] = [
      { kind: "all" },
      { kind: "mailbox", mailboxId: "hello" },
      { kind: "status", status: c.status },
      { kind: "trash" },
      { kind: "mailboxTrash", mailboxId: "hello" },
    ];
    for (const p of everyView) expect(await ids(store, p, undefined, 10)).toEqual([]);
    expect(await ids(store, { kind: "purging" }, undefined, 10)).toEqual([`hello/${c.id}`]);
    await store.transact([conversationPut({ ...tomb, version: tomb.version + 1, purgeDone: true }, tomb.version)]);
    for (const p of [...everyView, { kind: "purging" } as const]) expect(await ids(store, p, undefined, 10)).toEqual([]);
    expect(await store.getConversation("hello", c.id)).toMatchObject({ purgedAt: tomb.purgedAt, purgeDone: true });
  });

  it("deletes rows by key, and an RFC Message-ID row only while it points at the conversation", async () => {
    const store = await makeStore();
    const m = message();
    await store.transact([messagePut(m), rfcIndexPut("hello", "<a@example.org>", m.conversationId, m.id), rfcIndexPut("hello", "<b@example.org>", "000000002bbbbbbbbbbbb", "x")]);
    await store.deleteRfcIdIf("hello", "<a@example.org>", m.conversationId);
    await store.deleteRfcIdIf("hello", "<b@example.org>", m.conversationId);
    await store.deleteRfcIdIf("hello", "<missing@example.org>", m.conversationId);
    expect(await store.findConversationByRfcId("hello", "<a@example.org>")).toBeUndefined();
    expect(await store.findConversationByRfcId("hello", "<b@example.org>")).toMatchObject({ conversationId: "000000002bbbbbbbbbbbb" });
    const key = { pk: `CONV#${m.mailboxId}#${m.conversationId}`, sk: `MSG#${m.date}#${m.id}` };
    await store.deleteItems([key, { pk: "CONV#hello#nothing", sk: "META" }]);
    expect(await store.settleMessage(m, "delivered", "p", "r", ["unknown"])).toBe(false); // the message is gone
  });

  it("marks read without changing the version, and ignores a missing conversation", async () => {
    const store = await makeStore();
    const c = conversation();
    await store.transact([conversationPut(c, 0)]);
    // A stale version (a message arrived after the reader loaded the conversation) leaves it unread.
    await store.markRead("hello", c.id, c.version + 1);
    expect(await store.getConversation("hello", c.id)).toEqual(c);
    await store.markRead("hello", c.id, c.version);
    await store.markRead("hello", c.id, c.version);
    await store.markRead("hello", "000000009zzzzzzzzzzzz", 1);
    expect(await store.getConversation("hello", c.id)).toEqual({ ...c, unread: false });
    expect(await store.getConversation("hello", "000000009zzzzzzzzzzzz")).toBeUndefined();
  });

  it("settles a recorded message and refuses to create one that does not exist", async () => {
    const store = await makeStore();
    const m = message();
    await store.transact([messagePut(m)]);
    expect(await store.settleMessage(m, "delivered", "0100abc-000000", "<0100abc-000000@email.amazonses.com>", ["pending", "unknown", "accepted", "delayed"])).toBe(true);
    const [stored] = (await store.getConversationWithItems("hello", m.conversationId))?.messages ?? [];
    expect(stored).toBeUndefined(); // no conversation row: getConversationWithItems needs one
    await store.transact([conversationPut(conversation(), 0)]);
    expect((await store.getConversationWithItems("hello", m.conversationId))!.messages).toEqual([
      { ...m, sendStatus: "delivered", providerMessageId: "0100abc-000000", rfcMessageId: "<0100abc-000000@email.amazonses.com>" },
    ]);
    expect(await store.settleMessage({ ...m, id: "000000009zzzzzzzzzzzz" }, "delivered", "x", "<x@example.org>", ["accepted"])).toBe(false);
    expect((await store.getConversationWithItems("hello", m.conversationId))!.messages).toHaveLength(1);
  });

  it("moves a message's send status only forward: a status outside `replaces` is kept", async () => {
    const store = await makeStore();
    const m = { ...message(), sendStatus: "accepted" as const, providerMessageId: "0100abc-000000" };
    await store.transact([messagePut(m), conversationPut(conversation(), 0)]);
    const read = async () => (await store.getConversationWithItems("hello", m.conversationId))!.messages[0]!;
    expect(await store.settleMessage(m, "bounced", "0100abc-000000", "<r@x>", ["pending", "unknown", "accepted", "delayed", "delivered", "rejected"])).toBe(true);
    // A slower delay event: "bounced" is not among the statuses a delay may replace.
    expect(await store.settleMessage(m, "delayed", "0100abc-000000", "<r@x>", ["pending", "unknown", "accepted"])).toBe(false);
    expect((await read()).sendStatus).toBe("bounced");
    // The same status is applied again only to set another provider message ID.
    expect(await store.settleMessage(m, "bounced", "0100abc-000000", "<r@x>", [])).toBe(false);
    expect(await store.settleMessage(m, "bounced", "0100def-000000", "<d@x>", [])).toBe(true);
    expect(await read()).toMatchObject({ sendStatus: "bounced", providerMessageId: "0100def-000000" });
  });
});

describe("threading rows", () => {
  it("a message row replaces a ref row but never another message row; a ref never replaces anything", async () => {
    const store = await makeStore();
    await store.rfcRefPut("hello", "<parent@example.org>", "conv-a");
    await store.rfcRefPut("hello", "<parent@example.org>", "conv-b");
    expect(await store.findConversationByRfcId("hello", "<parent@example.org>")).toEqual({ conversationId: "conv-a", kind: "ref" });
    await store.transact([rfcIndexPut("hello", "<parent@example.org>", "conv-c", "msg-c")]);
    expect(await store.findConversationByRfcId("hello", "<parent@example.org>")).toEqual({ conversationId: "conv-c", kind: "message", messageId: "msg-c" });
    expect(await rejection(store.transact([rfcIndexPut("hello", "<parent@example.org>", "conv-d", "msg-d")]))).toBeInstanceOf(ConditionFailed);
    await store.rfcRefPut("hello", "<parent@example.org>", "conv-e");
    expect(await store.findConversationByRfcId("hello", "<parent@example.org>")).toEqual({ conversationId: "conv-c", kind: "message", messageId: "msg-c" });
    expect(await store.findConversationByRfcId("npo", "<parent@example.org>")).toBeUndefined();
  });

  it("finds an ingest marker whatever the case of the SES message ID, once", async () => {
    const store = await makeStore();
    await store.transact([ingestMarkerPut("hello", "EXAMPLE7c191be45", "conv-a", "2026-12-01T10:00:00.000Z")]);
    expect(await store.getIngestMarker("hello", "example7C191BE45")).toEqual({ conversationId: "conv-a" });
    expect(await store.getIngestMarker("npo", "EXAMPLE7c191be45")).toBeUndefined();
    expect(await rejection(store.transact([ingestMarkerPut("hello", "example7c191be45", "conv-b", "2026-12-01T10:00:00.000Z")]))).toBeInstanceOf(ConditionFailed);
  });
});

describe("send attempts", () => {
  it("creates an attempt once and moves it only from the expected status", async () => {
    const store = await makeStore();
    const a = attempt();
    expect(await store.putAttemptIf(a, "absent")).toBe(true);
    expect(await store.putAttemptIf({ ...a, status: "accepted" }, "absent")).toBe(false);
    expect(await store.putAttemptIf({ ...a, status: "accepted" }, "failed")).toBe(false);
    expect(await store.putAttemptIf({ ...a, status: "accepted", providerMessageId: "0100abc" }, "pending")).toBe(true);
    expect(await store.putAttemptIf({ ...a, status: "failed" }, "pending")).toBe(false);
    expect(await store.getAttempt("sub-alice", a.requestKey)).toEqual({ ...a, status: "accepted", providerMessageId: "0100abc" });
    expect(await store.getAttempt("sub-bob", a.requestKey)).toBeUndefined();
  });

  it("with the updatedAt it read, moves an attempt only if no other write landed since", async () => {
    const store = await makeStore();
    const a = attempt({ status: "delivered", updatedAt: "2026-12-01T10:00:00.000Z" });
    await store.putAttemptIf(a, "absent");
    const b = { ...a, recipients: [], updatedAt: "2026-12-31T08:00:00.000Z" };
    expect(await store.putAttemptIf(b, "delivered", a.updatedAt)).toBe(true);
    // A writer that read `a` before that write: same status, older copy.
    expect(await store.putAttemptIf({ ...a, status: "complained" }, "delivered", a.updatedAt)).toBe(false);
    expect(await rejection(store.transact([attemptPut({ ...a, status: "complained" }, "delivered", a.updatedAt)]))).toBeInstanceOf(ConditionFailed);
    expect(await store.getAttempt("sub-alice", a.requestKey)).toEqual(b);
  });

  it("lets exactly one of two concurrent claims of a request key win", async () => {
    const store = await makeStore();
    const results = await Promise.all([store.putAttemptIf(attempt(), "absent"), store.putAttemptIf(attempt({ payloadHash: "other" }), "absent")]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("keeps the provider index and outbox pointer written with an attempt", async () => {
    const store = await makeStore();
    const a = attempt({ messageId: "000000001bbbbbbbbbbbb" });
    const pointer = { messageId: a.messageId!, actorSub: a.actorSub, requestKey: a.requestKey, mailboxId: "hello" };
    const index = { providerMessageId: "0100abc", actorSub: a.actorSub, requestKey: a.requestKey, mailboxId: "hello", conversationId: a.conversationId, messageId: a.messageId! };
    await store.transact([attemptPut(a, "absent"), outboxPut(pointer), providerIndexPut(index)]);
    expect(await store.getOutbox(a.messageId!)).toEqual(pointer);
    expect(await store.getProviderIndex("0100abc")).toEqual(index);
    expect(await store.getOutbox("000000009zzzzzzzzzzzz")).toBeUndefined();
  });
});

describe("quotas", () => {
  it("counts up to the limit, gives uses back and never goes below zero", async () => {
    const store = await makeStore();
    await store.releaseQuota("user#a", "2026-12-01T10");
    expect(await store.consumeQuota("user#a", "2026-12-01T10", 2, 1)).toBe(true);
    expect(await store.consumeQuota("user#a", "2026-12-01T10", 2, 1)).toBe(true);
    expect(await store.consumeQuota("user#a", "2026-12-01T10", 2, 1)).toBe(false);
    expect(await store.consumeQuota("user#a", "2026-12-01T11", 2, 1)).toBe(true);
    await store.releaseQuota("user#a", "2026-12-01T10");
    expect(await store.consumeQuota("user#a", "2026-12-01T10", 2, 1)).toBe(true);
    expect(await store.consumeQuota("user#a", "2026-12-01T10", 2, 1)).toBe(false);
    for (let i = 0; i < 4; i++) await store.releaseQuota("user#a", "2026-12-01T10");
    expect(await store.consumeQuota("user#a", "2026-12-01T10", 2, 1)).toBe(true);
    expect(await store.consumeQuota("user#a", "2026-12-01T10", 2, 1)).toBe(true);
    expect(await store.consumeQuota("user#a", "2026-12-01T10", 2, 1)).toBe(false);
  });
});

describe("signatures and templates", () => {
  const sig = (sub: string, id: string, isDefault = false): SignatureRecord => ({ sub, id, name: `Sig ${id}`, html: "<p>Alice</p>", isDefault, updatedAt: "2026-12-01T10:00:00.000Z" });
  const tpl = (id: string, version: number): TemplateRecord => ({
    id,
    name: `Template ${id}`,
    html: "<p>Hi</p>",
    version,
    createdBy: { sub: "sub-bob", name: "Bob Ruiz" },
    updatedBy: { sub: "sub-bob", name: "Bob Ruiz" },
    updatedAt: "2026-12-01T10:00:00.000Z",
  });

  it("keeps signatures per member, in id order, and deletes only existing ones", async () => {
    const store = await makeStore();
    await store.transact([signaturePut(sig("sub-alice", "000000002bbbbbbbbbbbb")), signaturePut(sig("sub-alice", "000000001aaaaaaaaaaaa", true)), signaturePut(sig("sub-bob", "000000003cccccccccccc"))]);
    expect((await store.listSignatures("sub-alice")).map((s) => s.id)).toEqual(["000000001aaaaaaaaaaaa", "000000002bbbbbbbbbbbb"]);
    expect(await store.listSignatures("sub-alice")).toContainEqual(sig("sub-alice", "000000001aaaaaaaaaaaa", true));
    expect(await store.deleteSignature("sub-bob", "000000001aaaaaaaaaaaa")).toBe(false);
    expect(await store.deleteSignature("sub-alice", "000000001aaaaaaaaaaaa")).toBe(true);
    expect(await store.deleteSignature("sub-alice", "000000001aaaaaaaaaaaa")).toBe(false);
    expect((await store.listSignatures("sub-alice")).map((s) => s.id)).toEqual(["000000002bbbbbbbbbbbb"]);
    expect(await store.listSignatures("sub-dana")).toEqual([]);
  });

  it("writes and deletes templates only at the expected version", async () => {
    const store = await makeStore();
    expect(await store.putTemplate(tpl("000000001aaaaaaaaaaaa", 1), 0)).toBe(true);
    expect(await store.putTemplate(tpl("000000001aaaaaaaaaaaa", 1), 0)).toBe(false);
    expect(await store.putTemplate(tpl("000000001aaaaaaaaaaaa", 2), 1)).toBe(true);
    expect(await store.putTemplate(tpl("000000001aaaaaaaaaaaa", 3), 1)).toBe(false);
    expect(await store.putTemplate(tpl("000000002bbbbbbbbbbbb", 1), 0)).toBe(true);
    expect(await store.getTemplate("000000001aaaaaaaaaaaa")).toEqual(tpl("000000001aaaaaaaaaaaa", 2));
    expect(await store.deleteTemplate("000000001aaaaaaaaaaaa", 1)).toBe(false);
    expect(await store.deleteTemplate("000000001aaaaaaaaaaaa", 2)).toBe(true);
    expect(await store.deleteTemplate("000000009zzzzzzzzzzzz", 0)).toBe(false);
    expect(await store.listTemplates()).toEqual([tpl("000000002bbbbbbbbbbbb", 1)]);
  });
});

describe("starter templates marker", () => {
  const tpl = (id: string): TemplateRecord => ({
    id,
    name: `Starter ${id}`,
    html: "<p>Hi</p>",
    version: 1,
    createdBy: { sub: "system", name: "Blueprint Mail" },
    updatedBy: { sub: "system", name: "Blueprint Mail" },
    updatedAt: "2026-12-01T10:00:00.000Z",
    starter: true,
  });

  it("is written once with its templates; a second seeding writes nothing, even after the templates are deleted", async () => {
    const store = await makeStore();
    expect(await store.hasStarterTemplatesMarker()).toBe(false);
    await store.transact([starterTemplatesMarkerPut("2026-12-01T10:00:00.000Z", 2), templatePut(tpl("000000001aaaaaaaaaaaa"), 0), templatePut(tpl("000000002aaaaaaaaaaaa"), 0)]);
    expect(await store.hasStarterTemplatesMarker()).toBe(true);
    expect(await store.deleteTemplate("000000001aaaaaaaaaaaa", 1)).toBe(true);
    const again = await rejection(store.transact([starterTemplatesMarkerPut("2026-12-01T11:00:00.000Z", 1), templatePut(tpl("000000003aaaaaaaaaaaa"), 0)]));
    expect((again as ConditionFailed).reasons).toEqual(["ConditionalCheckFailed", "None"]);
    expect((await store.listTemplates()).map((t) => t.id)).toEqual(["000000002aaaaaaaaaaaa"]);
    expect((await store.listTemplates())[0]).toEqual(tpl("000000002aaaaaaaaaaaa"));
  });

  it("lets exactly one of two concurrent seedings write", async () => {
    const store = await makeStore();
    const results = await Promise.allSettled([
      store.transact([starterTemplatesMarkerPut("2026-12-01T10:00:00.000Z", 1), templatePut(tpl("000000001aaaaaaaaaaaa"), 0)]),
      store.transact([starterTemplatesMarkerPut("2026-12-01T10:00:00.000Z", 1), templatePut(tpl("000000002aaaaaaaaaaaa"), 0)]),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await store.listTemplates()).toHaveLength(1);
  });
});

describe("member profiles", () => {
  const profile = (sub: string, over: Partial<ProfileRecord> = {}): ProfileRecord => ({
    sub,
    name: "Rosa Diaz",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    version: 1,
    ...over,
  });

  it("writes a profile only at the expected version and keeps one per member", async () => {
    const store = await makeStore();
    expect(await store.putProfile(profile("sub-rosa"), 0)).toBe(true);
    expect(await store.putProfile(profile("sub-rosa"), 0)).toBe(false);
    expect(await store.putProfile(profile("sub-rosa", { role: "VP of Outreach", version: 2 }), 1)).toBe(true);
    expect(await store.putProfile(profile("sub-rosa", { role: "Stale", version: 2 }), 1)).toBe(false);
    expect(await store.getProfile("sub-rosa")).toEqual(profile("sub-rosa", { role: "VP of Outreach", version: 2 }));
    expect(await store.getProfile("sub-sam")).toBeUndefined();
  });

  it("lists every profile without key attributes or undefined fields", async () => {
    const store = await makeStore();
    const photo = { key: "photos/sub-b/0123456789abcdef0123456789abcdef", contentType: "image/png" as const, size: 10, updatedAt: "2026-12-01T10:00:00.000Z" };
    await store.putProfile(profile("sub-b", { photo, role: undefined }), 0);
    await store.putProfile(profile("sub-a", { name: "Sam Ortiz" }), 0);
    const all = await store.listProfiles();
    expect(all.map((p) => p.sub)).toEqual(["sub-a", "sub-b"]);
    expect(all[1]).toEqual(profile("sub-b", { photo }));
    expect("role" in all[1]!).toBe(false);
    expect(Object.keys(all[0]!).filter((k) => KEY_ATTRIBUTES.includes(k))).toEqual([]);
  });

  it("lets exactly one of two concurrent writes at the same version win", async () => {
    const store = await makeStore();
    await store.putProfile(profile("sub-rosa"), 0);
    const results = await Promise.all([
      store.putProfile(profile("sub-rosa", { role: "A", version: 2 }), 1),
      store.putProfile(profile("sub-rosa", { role: "B", version: 2 }), 1),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});

describe("activity indexes", () => {
  const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

  it("orders every partition newest first, with ties broken by conversation id then mailbox", async () => {
    const store = await makeStore();
    const rows = [
      conversation({ mailboxId: "hello", id: "000000001aaaaaaaaaaaa", lastActivityAt: at(1) }),
      conversation({ mailboxId: "npo", id: "000000002aaaaaaaaaaaa", lastActivityAt: at(3) }),
      conversation({ mailboxId: "hello", id: "000000003aaaaaaaaaaaa", lastActivityAt: at(3) }),
      conversation({ mailboxId: "sponsor", id: "000000003aaaaaaaaaaaa", lastActivityAt: at(3), status: "resolved" }),
      conversation({ mailboxId: "npo", id: "000000004aaaaaaaaaaaa", lastActivityAt: at(2), status: "waiting" }),
    ];
    await store.transact(rows.map((c) => conversationPut(c, 0)));
    expect(await ids(store, { kind: "all" }, undefined, 10)).toEqual([
      "sponsor/000000003aaaaaaaaaaaa",
      "hello/000000003aaaaaaaaaaaa",
      "npo/000000002aaaaaaaaaaaa",
      "npo/000000004aaaaaaaaaaaa",
      "hello/000000001aaaaaaaaaaaa",
    ]);
    expect(await ids(store, { kind: "status", status: "needs_response" }, undefined, 10)).toEqual([
      "hello/000000003aaaaaaaaaaaa",
      "npo/000000002aaaaaaaaaaaa",
      "hello/000000001aaaaaaaaaaaa",
    ]);
    expect(await ids(store, { kind: "mailbox", mailboxId: "npo" }, undefined, 10)).toEqual(["npo/000000002aaaaaaaaaaaa", "npo/000000004aaaaaaaaaaaa"]);
    expect(await ids(store, { kind: "mailbox", mailboxId: "design" }, undefined, 10)).toEqual([]);
    expect(await ids(store, { kind: "status", status: "waiting" }, undefined, 10)).toEqual(["npo/000000004aaaaaaaaaaaa"]);
  });

  it("reads below an exclusive bound, and a page that reaches its limit reports more", async () => {
    const store = await makeStore();
    await store.transact([1, 2, 3].map((m) => conversationPut(conversation({ id: `00000000${m}aaaaaaaaaaaa`, lastActivityAt: at(m) }), 0)));
    const first = await store.queryActivity({ kind: "all" }, undefined, 2);
    expect([first.items.map((c) => c.id), first.exhausted]).toEqual([["000000003aaaaaaaaaaaa", "000000002aaaaaaaaaaaa"], false]);
    const bound = `${at(2)}#000000002aaaaaaaaaaaa#hello`;
    const rest = await store.queryActivity({ kind: "all" }, bound, 1);
    expect([rest.items.map((c) => c.id), rest.exhausted]).toEqual([["000000001aaaaaaaaaaaa"], false]);
    const end = await store.queryActivity({ kind: "all" }, `${at(1)}#000000001aaaaaaaaaaaa#hello`, 1);
    expect([end.items, end.exhausted]).toEqual([[], true]);
    const short = await store.queryActivity({ kind: "all" }, bound, 5);
    expect([short.items.length, short.exhausted]).toEqual([1, true]);
    expect(Object.keys(first.items[0]!).filter((k) => KEY_ATTRIBUTES.includes(k))).toEqual([]);
  });

  it("a status change moves the conversation between status partitions in the same conditional write", async () => {
    const store = await makeStore();
    const c = conversation();
    await store.transact([conversationPut(c, 0)]);
    await store.transact([conversationPut({ ...c, status: "resolved", version: 2 }, 1)]);
    expect(await ids(store, { kind: "status", status: "needs_response" }, undefined, 10)).toEqual([]);
    expect(await ids(store, { kind: "status", status: "resolved" }, undefined, 10)).toEqual(["hello/000000001aaaaaaaaaaaa"]);
    // A losing write moves nothing.
    await rejection(store.transact([conversationPut({ ...c, status: "waiting", version: 2 }, 1)]));
    expect(await ids(store, { kind: "status", status: "waiting" }, undefined, 10)).toEqual([]);
    expect(await ids(store, { kind: "all" }, undefined, 10)).toEqual(["hello/000000001aaaaaaaaaaaa"]);
    // New activity moves it to the top of every partition it is in.
    await store.transact([conversation({ id: "000000002aaaaaaaaaaaa", lastActivityAt: at(30) })].map((x) => conversationPut(x, 0)));
    await store.transact([conversationPut({ ...c, status: "resolved", version: 3, lastActivityAt: at(45) }, 2)]);
    expect(await ids(store, { kind: "all" }, undefined, 10)).toEqual(["hello/000000001aaaaaaaaaaaa", "hello/000000002aaaaaaaaaaaa"]);
    expect(await ids(store, { kind: "mailbox", mailboxId: "hello" }, undefined, 10)).toEqual(["hello/000000001aaaaaaaaaaaa", "hello/000000002aaaaaaaaaaaa"]);
  });
});
