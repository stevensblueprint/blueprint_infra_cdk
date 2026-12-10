import { afterAll, describe, expect, it, vi } from "vitest";
import { simpleParser } from "mailparser";
import { AppError } from "../src/errors.js";
import { handleApi } from "../src/http/router.js";
import { logger } from "../src/log.js";
import type { SesEventDetail } from "../src/schemas.js";
import type { Me, PhotoUploadTicket, Profile } from "../src/api-types.js";
import { sesRfcMessageId } from "../src/transport.js";
import type { ConversationRecord } from "../src/domain.js";
import { conversationPut, rfcIndexPut } from "../src/store.js";
import { MailService } from "../src/service.js";
import { STARTER_TEMPLATES } from "../src/starter-templates.js";
import { alice, bob, dana, key, MAILBOXES, mail, makeHarness, rosa, stopDynamo, type Harness } from "./harness.js";

afterAll(() => stopDynamo());

async function expectError(p: Promise<unknown>, code: string): Promise<AppError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).code).toBe(code);
  return err as AppError;
}

describe("ingestion and mailbox attribution", () => {
  it("attributes mail by envelope recipient, including Bcc, and shows every mailbox to every member", async () => {
    const h = await makeHarness();
    // Visible To is hello only; npo received it as Bcc (envelope recipient).
    const raw = await mail({ from: "Pat Lee <pat@partner.example.org>", to: "hello@sitblueprint.com", subject: "Volunteer day" });
    const res = await h.deliver(raw, ["hello@sitblueprint.com", "npo@sitblueprint.com"]);
    expect(res.stored.sort()).toEqual(["hello", "npo"]);

    const helloList = await h.service.listConversations({ mailboxId: "hello" });
    expect(helloList.conversations).toHaveLength(1);
    expect(helloList.conversations[0]).toMatchObject({ subject: "Volunteer day", status: "needs_response", unread: true });
    expect((await h.service.listConversations({ mailboxId: "npo" })).conversations).toHaveLength(1);

    await h.deliver(await mail({ from: "noreply@account.example.com", to: "design@sitblueprint.com", subject: "Your code is 123456" }), ["design@sitblueprint.com"]);
    const all = await h.service.listConversations({});
    expect(all.conversations.map((c) => c.mailboxId).sort()).toEqual(["design", "hello", "npo"]);
    const [designConv] = (await h.service.listConversations({ mailboxId: "design" })).conversations;
    expect((await h.service.getConversation("design", designConv!.id)).subject).toBe("Your code is 123456");
    expect((await h.service.me(dana)).mailboxes.map((m) => m.id)).toEqual(["hello", "npo", "sponsor", "design", "gmail"]);
    await expectError(h.service.listConversations({ mailboxId: "nope" }), "not_found");
  });

  it("does not attribute by To header alone and quarantines unknown recipients and viruses", async () => {
    const h = await makeHarness();
    const raw = await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Spoofed To" });
    expect(await h.deliver(raw, ["unknown@example.org"])).toMatchObject({ quarantined: "no_known_recipient" });
    expect(await h.deliver(raw, ["hello@sitblueprint.com"], { verdicts: { virus: "FAIL" } })).toMatchObject({ quarantined: "virus" });
    expect((await h.service.listConversations({})).conversations).toHaveLength(0);
  });

  it("deduplicates repeated receipt events and repeated Message-IDs", async () => {
    const h = await makeHarness();
    const raw = await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Once", messageId: "<dup-1@example.org>" });
    await h.deliver(raw, ["hello@sitblueprint.com"], { sesMessageId: "ses-a" });
    expect((await h.deliver(raw, ["hello@sitblueprint.com"], { sesMessageId: "ses-a" })).skipped).toEqual(["hello"]);
    expect((await h.deliver(raw, ["hello@sitblueprint.com"], { sesMessageId: "ses-b" })).skipped).toEqual(["hello"]);
    const [c] = (await h.service.listConversations({})).conversations;
    expect(c!.messageCount).toBe(1);
  });

  it("flags spam and failed authentication", async () => {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "a@example.org", to: "hello@sitblueprint.com", subject: "Spam" }), ["hello@sitblueprint.com"], { verdicts: { spam: "FAIL" } });
    await h.deliver(await mail({ from: "b@example.org", to: "hello@sitblueprint.com", subject: "Spoof" }), ["hello@sitblueprint.com"], { verdicts: { dmarc: "FAIL" } });
    await h.deliver(await mail({ from: "c@example.org", to: "hello@sitblueprint.com", subject: "Fine" }), ["hello@sitblueprint.com"]);
    const list = (await h.service.listConversations({})).conversations;
    expect(list.find((c) => c.subject === "Spam")!.flags).toContain("spam");
    expect(list.find((c) => c.subject === "Spoof")!.flags).toContain("auth_failed");
    expect(list.find((c) => c.subject === "Fine")!.flags).toEqual([]);
  });

  it("finds the conversation for an SES message ID, the target of Discord's Open email link", async () => {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "a@example.org", to: "npo@sitblueprint.com", subject: "Linked" }), ["npo@sitblueprint.com"], { sesMessageId: "abc123def456ghi789" });
    const [c] = (await h.service.listConversations({})).conversations;
    expect(await h.service.findBySesMessage("npo", "abc123def456ghi789")).toEqual({ mailboxId: "npo", conversationId: c!.id });
    const missing = await expectError(h.service.findBySesMessage("npo", "notprocessedyet0001"), "not_found");
    expect(missing.message).toMatch(/isn't in Blueprint Mail yet/);
    await expectError(h.service.findBySesMessage("hello", "abc123def456ghi789"), "not_found"); // filed under npo only
    await expectError(h.service.findBySesMessage("npo", "../../etc"), "not_found");
    await expectError(h.service.findBySesMessage("nope", "abc123def456ghi789"), "not_found");
  });

  it("finds a message whose SES ID has uppercase letters, in any case, and still reads its raw file by the exact ID", async () => {
    const h = await makeHarness();
    // The format of the sample inbound messageId in the SES receiving documentation.
    const sesMessageId = "EXAMPLE7c191be45-e9aedb9a-02f9-4d12-a87d-dd0099a07f8a-000000";
    expect((await h.deliver(await mail({ from: "a@example.org", to: "npo@sitblueprint.com", subject: "Mixed case" }), ["npo@sitblueprint.com"], { sesMessageId })).stored).toEqual(["npo"]);
    const [c] = (await h.service.listConversations({})).conversations;
    const where = { mailboxId: "npo", conversationId: c!.id };
    expect(await h.service.findBySesMessage("npo", sesMessageId)).toEqual(where);
    expect(await h.service.findBySesMessage("npo", sesMessageId.toLowerCase())).toEqual(where);
    expect((await h.service.getConversation("npo", c!.id)).messages[0]!.subject).toBe("Mixed case");
    // A repeated receipt event in another case is still the same message.
    expect((await h.deliver(await mail({ from: "a@example.org", to: "npo@sitblueprint.com", subject: "Mixed case" }), ["npo@sitblueprint.com"], { sesMessageId: sesMessageId.toLowerCase() })).skipped).toEqual(["npo"]);
  });

  it("sanitizes HTML, blocks remote content and keeps attachments behind authorization", async () => {
    const h = await makeHarness();
    const raw = await mail({
      from: "x@example.org",
      to: "hello@sitblueprint.com",
      subject: "Rich",
      html: '<p onclick="steal()">Hi<script>alert(1)</script><img src="https://tracker.example.org/p.gif"><a href="javascript:alert(1)">x</a><a href="https://example.org">ok</a></p>',
      attachments: [{ filename: "../../budget.csv", content: "a,b\n1,2\n", contentType: "text/csv" }],
    });
    await h.deliver(raw, ["hello@sitblueprint.com"]);
    const [c] = (await h.service.listConversations({})).conversations;
    const detail = await h.service.getConversation("hello", c!.id);
    const m = detail.messages[0]!;
    expect(m.html).not.toMatch(/script|onclick|javascript:|tracker/);
    expect(m.html).toContain('href="https://example.org"');
    expect(m.remoteContentBlocked).toBe(true);
    expect(m.attachments[0]).toMatchObject({ filename: ".._.._budget.csv", contentType: "text/csv" });
    const link = await h.service.attachmentLink("hello", c!.id, m.id, 0);
    const verified = h.blobs.verify(new URL(link.url).searchParams)!;
    expect((await h.blobs.get(verified.ref))!.toString()).toBe("a,b\n1,2\n");
    await expectError(h.service.attachmentLink("hello", c!.id, m.id, 9), "not_found");
  });
});

describe("replying", () => {
  async function setup() {
    const h = await makeHarness();
    const raw = await mail({
      from: "Pat Lee <pat@partner.example.org>",
      replyTo: "Grants Desk <grants@partner.example.org>",
      to: "hello@sitblueprint.com",
      subject: "Partnership",
      messageId: "<orig-1@partner.example.org>",
      references: "<earlier-0@partner.example.org>",
    });
    await h.deliver(raw, ["hello@sitblueprint.com"]);
    const [c] = (await h.service.listConversations({})).conversations;
    return { h, c: c! };
  }

  it("replies from the receiving address to Reply-To with correct threading headers", async () => {
    const { h, c } = await setup();
    const detail = await h.service.getConversation("hello", c.id, alice);
    expect(detail.replyDefaults).toEqual({
      to: [{ address: "grants@partner.example.org", name: "Grants Desk" }],
      cc: [],
      subject: "Re: Partnership",
      from: { address: "hello@sitblueprint.com", name: "Alice Ng (Stevens Blueprint)" },
    });
    const res = await h.service.reply(alice, "hello", c.id, { requestKey: key(), to: detail.replyDefaults.to, cc: [], html: "Thanks, we'd love to." });
    expect(res.attempt.status).toBe("accepted");
    expect(res.conversation.status).toBe("waiting");

    expect(h.transport.calls).toHaveLength(1);
    const call = h.transport.calls[0]!;
    // SES replaces the delivered From header with this value, so it carries the display name too.
    expect(call.from).toBe('"Alice Ng (Stevens Blueprint)" <hello@sitblueprint.com>');
    expect(call.recipients).toEqual(["grants@partner.example.org"]);
    const sent = await simpleParser(call.raw);
    expect(sent.from?.text).toBe('"Alice Ng (Stevens Blueprint)" <hello@sitblueprint.com>');
    expect(sent.replyTo).toBeUndefined(); // replies go to the From address, the shared mailbox
    expect(sent.subject).toBe("Re: Partnership");
    expect(sent.inReplyTo).toBe("<orig-1@partner.example.org>");
    expect(sent.references).toEqual(["<earlier-0@partner.example.org>", "<orig-1@partner.example.org>"]);

    const after = await h.service.getConversation("hello", c.id);
    const out = after.messages.at(-1)!;
    expect(out).toMatchObject({ direction: "outbound", sentBy: { sub: alice.sub, name: alice.name }, sendStatus: "accepted", text: "Thanks, we'd love to." });
    expect(after.history.map((e) => e.action)).toEqual(["ingested", "replied"]);
  });

  it("threads the correspondent's next reply via our Message-ID or the SES-assigned one", async () => {
    const { h, c } = await setup();
    const res = await h.service.reply(alice, "hello", c.id, { requestKey: key(), to: [{ address: "grants@partner.example.org" }], cc: [], html: "First" });
    const sentId = (await simpleParser(h.transport.calls[0]!.raw)).messageId!;
    await h.deliver(await mail({ from: "grants@partner.example.org", to: "hello@sitblueprint.com", subject: "Re: Partnership", inReplyTo: sentId }), ["hello@sitblueprint.com"]);
    let list = (await h.service.listConversations({})).conversations;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ messageCount: 3, status: "needs_response", unread: true });

    const attempt = await h.store.getAttempt(alice.sub, res.attempt.requestKey);
    await h.deliver(
      await mail({ from: "grants@partner.example.org", to: "hello@sitblueprint.com", subject: "Re: Partnership", inReplyTo: sesRfcMessageId(attempt!.providerMessageId!, "us-east-1") }),
      ["hello@sitblueprint.com"],
    );
    list = (await h.service.listConversations({})).conversations;
    expect(list).toHaveLength(1);
    // Same subject, no reply headers: a new conversation, never merged by subject.
    await h.deliver(await mail({ from: "other@example.org", to: "hello@sitblueprint.com", subject: "Re: Partnership" }), ["hello@sitblueprint.com"]);
    expect((await h.service.listConversations({})).conversations).toHaveLength(2);
  });

  it("our own copy received back via Cc does not duplicate the sent message", async () => {
    const { h, c } = await setup();
    await h.service.reply(alice, "hello", c.id, { requestKey: key(), to: [{ address: "grants@partner.example.org" }], cc: [{ address: "npo@sitblueprint.com" }], html: "Looping npo" });
    const raw = h.transport.calls[0]!.raw;
    const res = await h.deliver(raw, ["npo@sitblueprint.com"]);
    expect(res.stored).toEqual(["npo"]);
    await h.deliver(raw, ["hello@sitblueprint.com"]);
    const helloConv = await h.service.getConversation("hello", c.id);
    expect(helloConv.messages).toHaveLength(2);
  });

  it("never sends twice for the same request key, including concurrent double clicks", async () => {
    const { h, c } = await setup();
    const req = { requestKey: key(), to: [{ address: "grants@partner.example.org" }], cc: [], html: "Once only" };
    h.transport.delayMs = 50;
    const [a, b] = await Promise.allSettled([h.service.reply(alice, "hello", c.id, req), h.service.reply(alice, "hello", c.id, req)]);
    expect(h.transport.calls).toHaveLength(1);
    // The second click finds the first still sending: 409 send_in_progress, never a placeholder 200.
    const sent = [a, b].find((r) => r.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof h.service.reply>>>;
    const busy = [a, b].find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(sent.value.attempt.status).toBe("accepted");
    expect(busy.reason).toBeInstanceOf(AppError);
    expect([(busy.reason as AppError).code, (busy.reason as AppError).status]).toEqual(["send_in_progress", 409]);
    const again = await h.service.reply(alice, "hello", c.id, req);
    expect(again.attempt.status).toBe("accepted");
    expect(h.transport.calls).toHaveLength(1);
    await expectError(h.service.reply(alice, "hello", c.id, { ...req, html: "Different" }), "conflict");
    expect((await h.service.getConversation("hello", c.id)).messages).toHaveLength(2);
  });

  it("does not retry an unknown outcome and reports a stale pending attempt as unknown", async () => {
    const { h, c } = await setup();
    h.transport.next.push({ kind: "unknown", message: "timeout" });
    const req = { requestKey: key(), to: [{ address: "grants@partner.example.org" }], cc: [], html: "Maybe sent" };
    const first = await h.service.reply(alice, "hello", c.id, req);
    expect(first.attempt.status).toBe("unknown");
    expect((await h.service.reply(alice, "hello", c.id, req)).attempt.status).toBe("unknown");
    expect(h.transport.calls).toHaveLength(1);
    const detail = await h.service.getConversation("hello", c.id);
    expect(detail.messages.at(-1)!.sendStatus).toBe("unknown");
    expect(detail.history.at(-1)!.action).toBe("send_unknown");

    // A process that died mid-send leaves `pending`; after two minutes it reads as unknown.
    const orphan = { ...(await h.store.getAttempt(alice.sub, req.requestKey))!, requestKey: key(), status: "pending" as const, updatedAt: h.clock.now.toISOString() };
    await h.store.putAttemptIf(orphan, "absent");
    h.clock.now = new Date(h.clock.now.getTime() + 3 * 60_000);
    expect((await h.service.sendAttempt(alice, orphan.requestKey)).status).toBe("unknown");
    await expectError(h.service.sendAttempt(bob, orphan.requestKey), "not_found");
  });

  it("lets a definite rejection be retried with the same key, once", async () => {
    const { h, c } = await setup();
    h.transport.next.push({ kind: "throttled", message: "slow down" });
    const req = { requestKey: key(), to: [{ address: "grants@partner.example.org" }], cc: [], html: "Retry me" };
    const first = await h.service.reply(alice, "hello", c.id, req);
    expect(first.attempt).toMatchObject({ status: "failed", error: { category: "throttled" } });
    const second = await h.service.reply(alice, "hello", c.id, req);
    expect(second.attempt.status).toBe("accepted");
    expect(h.transport.calls).toHaveLength(2);
  });

  it("a failure before the provider call fails the attempt, returns the quota and can be retried", async () => {
    const { h, c } = await setup();
    h.config.quota.perUserHour = 1;
    const put = h.blobs.put.bind(h.blobs);
    h.blobs.put = async () => {
      throw new Error("S3 unavailable");
    };
    const req = { requestKey: key(), to: [{ address: "grants@partner.example.org" }], cc: [], html: "Prepared but not sent" };
    await expectError(h.service.reply(alice, "hello", c.id, req), "internal");
    expect(h.transport.calls).toHaveLength(0);
    h.clock.now = new Date(h.clock.now.getTime() + 3 * 60_000);
    expect(await h.service.sendAttempt(alice, req.requestKey)).toMatchObject({ status: "failed", error: { category: "internal" } });
    h.blobs.put = put;
    // The quota of 1 was returned, and the same key is accepted on retry.
    expect((await h.service.reply(alice, "hello", c.id, req)).attempt.status).toBe("accepted");
    expect(h.transport.calls).toHaveLength(1);
  });

  it("records and counts an accepted reply whose SES Message-ID is already indexed to another message", async () => {
    const { h, c } = await setup();
    const providerMessageId = "0100aaaabbbbccccdddd-000000";
    h.transport.next.push({ kind: "accepted", providerMessageId });
    // A colliding index row (our own copy received back first) makes that index write fail its condition.
    const sesId = sesRfcMessageId(providerMessageId, "us-east-1");
    await h.store.transact([rfcIndexPut("hello", sesId, "other-conversation", "other-message")]);
    const res = await h.service.reply(alice, "hello", c.id, { requestKey: key(), to: [{ address: "grants@partner.example.org" }], cc: [], html: "Sent anyway" });
    expect(res.attempt.status).toBe("accepted");
    expect(res.conversation).toMatchObject({ id: c.id, messageCount: c.messageCount + 1, lastDirection: "outbound" });
    const detail = await h.service.getConversation("hello", c.id);
    expect(detail.messages.at(-1)).toMatchObject({ direction: "outbound", sentBy: { name: "Alice Ng" } });
    expect(detail.history.filter((e) => e.action === "replied")).toHaveLength(1);
    // The index row keeps pointing at the message that had the Message-ID first.
    expect(await h.store.findConversationByRfcId("hello", sesId)).toMatchObject({ conversationId: "other-conversation", messageId: "other-message" });
  });

  it("refuses a reply when a newer message arrived since the sender loaded the conversation", async () => {
    const { h, c } = await setup();
    const seen = (await h.service.getConversation("hello", c.id)).messages.at(-1)!.id;
    const to = [{ address: "grants@partner.example.org" }];
    const bobReq = { requestKey: key(), to, cc: [], html: "Bob's answer", expectedLatestMessageId: seen };
    expect((await h.service.reply(bob, "hello", c.id, bobReq)).attempt.status).toBe("accepted");

    // Alice was looking at the same version: nothing is sent, and she gets the current conversation.
    const aliceReq = { requestKey: key(), to, cc: [], html: "Alice's answer", expectedLatestMessageId: seen };
    const stale = await expectError(h.service.reply(alice, "hello", c.id, aliceReq), "conflict");
    expect(stale.status).toBe(409);
    expect(stale.message).toMatch(/Bob Ruiz replied/);
    expect(stale.current).toMatchObject({ id: c.id, messageCount: 2, lastDirection: "outbound", status: "waiting" });
    expect(h.transport.calls).toHaveLength(1);

    // Bob's retry of his own request is not a conflict with his own message.
    expect((await h.service.reply(bob, "hello", c.id, bobReq)).attempt.status).toBe("accepted");
    expect(h.transport.calls).toHaveLength(1);

    // "Send anyway": the same request without the check goes out once.
    const { expectedLatestMessageId: _dropped, ...anyway } = aliceReq;
    expect((await h.service.reply(alice, "hello", c.id, anyway)).attempt.status).toBe("accepted");
    expect(h.transport.calls).toHaveLength(2);

    // A new inbound message is newer too; checking against the newest message passes.
    const latest = (await h.service.getConversation("hello", c.id)).messages.at(-1)!.id;
    await h.deliver(await mail({ from: "Pat Lee <pat@partner.example.org>", to: "hello@sitblueprint.com", subject: "Re: Partnership", inReplyTo: "<orig-1@partner.example.org>" }), ["hello@sitblueprint.com"]);
    const inbound = await expectError(h.service.reply(dana, "hello", c.id, { requestKey: key(), to, cc: [], html: "Late", expectedLatestMessageId: latest }), "conflict");
    expect(inbound.message).toMatch(/Pat Lee wrote/);
    const newest = (await h.service.getConversation("hello", c.id)).messages.at(-1)!.id;
    expect((await h.service.reply(dana, "hello", c.id, { requestKey: key(), to, cc: [], html: "Current", expectedLatestMessageId: newest })).attempt.status).toBe("accepted");
  });

  it("enforces send quotas before contacting SES and validates input", async () => {
    const { h, c } = await setup();
    h.config.quota.perUserHour = 2;
    const send = (text: string) => h.service.reply(alice, "hello", c.id, { requestKey: key(), to: [{ address: "grants@partner.example.org" }], cc: [], html: text });
    await send("1");
    await send("2");
    await expectError(send("3"), "quota_exceeded");
    expect(h.transport.calls).toHaveLength(2);
    // Malformed requests (bad key, header injection, no recipient) are refused at the HTTP boundary: see "HTTP boundary validation".
    await expectError(h.service.reply(bob, "hello", c.id, { requestKey: key(), to: [{ address: "a@example.org" }], cc: [], html: "<p> </p><script>alert(1)</script>" }), "invalid");
    await expectError(h.service.compose(alice, { mailboxId: "gmail", requestKey: key(), subject: "Hi", to: [{ address: "a@example.org" }], cc: [], html: "x" }), "mailbox_unavailable");
  });

  it("composes a new conversation from a permitted mailbox", async () => {
    const h = await makeHarness();
    const res = await h.service.compose(alice, { mailboxId: "sponsor", requestKey: key(), subject: "Sponsorship 2027", to: [{ address: "lead@company.example.org" }], cc: [], html: "Hello" });
    expect(res.attempt.status).toBe("accepted");
    const detail = await h.service.getConversation("sponsor", res.conversation.id);
    expect(detail).toMatchObject({ subject: "Sponsorship 2027", status: "waiting", messageCount: 1 });
    expect((await h.service.listConversations({ view: "sent" })).conversations.map((c) => c.id)).toEqual([res.conversation.id]);
  });

  it("shows the sender's own signature wordmark, without the blocked-images notice", async () => {
    const h = await makeHarness();
    const wordmark = `<img src="${h.config.webBaseUrl}/brand/wordmark-blue@3x.png" width="94" height="19" alt="Stevens Blueprint">`;
    const res = await h.service.compose(alice, { mailboxId: "sponsor", requestKey: key(), subject: "Hi", to: [{ address: "lead@company.example.org" }], cc: [], html: `<p>Hello</p><p>${wordmark}</p>` });
    expect((await simpleParser(h.transport.calls[0]!.raw)).html).toContain(`${h.config.webBaseUrl}/brand/wordmark-blue@3x.png`); // recipients get the image
    const m = (await h.service.getConversation("sponsor", res.conversation.id)).messages[0]!;
    expect(m.html).toContain(`<img src="${h.config.webBaseUrl}/brand/wordmark-blue@3x.png" width="94" height="19" alt="Stevens Blueprint" />`);
    expect(m.remoteContentBlocked).toBe(false);
  });

  it("sends a file with no message text, as the composer allows", async () => {
    const h = await makeHarness();
    const attachments = [{ filename: "budget.csv", contentType: "text/csv", contentBase64: Buffer.from("a,b").toString("base64") }];
    const res = await h.service.compose(alice, { mailboxId: "sponsor", requestKey: key(), subject: "Budget", to: [{ address: "lead@company.example.org" }], cc: [], html: "<p></p>", attachments });
    expect(res.attempt.status).toBe("accepted");
    expect((await simpleParser(h.transport.calls[0]!.raw)).attachments.map((a) => a.filename)).toEqual(["budget.csv"]);
    await expectError(h.service.compose(alice, { mailboxId: "sponsor", requestKey: key(), subject: "Empty", to: [{ address: "lead@company.example.org" }], cc: [], html: "<p></p>" }), "invalid");
  });
});

describe("status", () => {
  async function setup() {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Status me" }), ["hello@sitblueprint.com"]);
    const [c] = (await h.service.listConversations({})).conversations;
    return { h, c: c! };
  }

  it("resolve sends no email and new inbound mail reopens the conversation", async () => {
    const { h, c } = await setup();
    const resolved = await h.service.setStatus(alice, "hello", c.id, { expectedVersion: c.version, status: "resolved" });
    expect(resolved.status).toBe("resolved");
    expect(h.transport.calls).toHaveLength(0);
    expect((await h.service.listConversations({ view: "resolved" })).conversations).toHaveLength(1);
    const msgId = (await h.store.getConversationWithItems("hello", c.id))!.messages[0]!.rfcMessageId;
    await h.deliver(await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Re: Status me", inReplyTo: msgId }), ["hello@sitblueprint.com"]);
    const reopened = (await h.service.listConversations({})).conversations[0]!;
    expect(reopened).toMatchObject({ id: c.id, status: "needs_response", unread: true });
    const detail = await h.service.getConversation("hello", c.id);
    expect(detail.history.map((e) => [e.action, e.actor.name])).toEqual([
      ["ingested", "Blueprint Mail"],
      ["status_changed", "Alice Ng"],
      ["ingested", "Blueprint Mail"],
    ]);
  });

  it("lets exactly one of two concurrent status changes win and shows the newer state", async () => {
    const { h, c } = await setup();
    const results = await Promise.allSettled([
      h.service.setStatus(alice, "hello", c.id, { expectedVersion: c.version, status: "resolved" }),
      h.service.setStatus(bob, "hello", c.id, { expectedVersion: c.version, status: "waiting" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = (results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason as AppError;
    expect(lost.code).toBe("conflict");
    expect(lost.current).toMatchObject({ id: c.id, version: c.version + 1 });
  });
});

describe("a mailbox whose mail needs no response (inboundStatus resolved)", () => {
  // design@ only receives sign-in codes; hello@ keeps the default.
  const harness = () => makeHarness({ mailboxes: MAILBOXES.map((m) => (m.id === "design" ? { ...m, inboundStatus: "resolved" as const } : m)) });
  const deliverTo = async (h: Harness, mb: string, subject: string, inReplyTo?: string) =>
    h.deliver(await mail({ from: "x@example.org", to: `${mb}@sitblueprint.com`, subject, ...(inReplyTo ? { inReplyTo } : {}) }), [`${mb}@sitblueprint.com`]);
  const subjects = async (h: Harness, q: Parameters<Harness["service"]["listConversations"]>[0]) =>
    (await h.service.listConversations(q)).conversations.map((c) => c.subject);
  const firstMessageId = async (h: Harness, mb: string, id: string) => (await h.store.getConversationWithItems(mb, id))!.messages[0]!.rfcMessageId;

  it("starts new conversations resolved and unread, outside Needs response, in every mailbox scope", async () => {
    const h = await harness();
    await deliverTo(h, "design", "Your sign-in code");
    await deliverTo(h, "hello", "Question for Blueprint");
    const code = (await h.service.listConversations({ q: "sign-in" })).conversations[0]!;
    expect(code).toMatchObject({ mailboxId: "design", status: "resolved", unread: true });
    expect(await subjects(h, { view: "needs_response" })).toEqual(["Question for Blueprint"]);
    expect(await subjects(h, { mailboxId: "design", view: "needs_response" })).toEqual([]);
    for (const view of ["all", "unread"] as const) {
      expect([view, await subjects(h, { view })]).toEqual([view, ["Question for Blueprint", "Your sign-in code"]]);
      expect([view, await subjects(h, { mailboxId: "design", view })]).toEqual([view, ["Your sign-in code"]]);
    }
    expect(await subjects(h, { view: "resolved" })).toEqual(["Your sign-in code"]);
    expect(await subjects(h, { mailboxId: "design", view: "resolved" })).toEqual(["Your sign-in code"]);
    expect((await h.service.getConversation("design", code.id)).history.map((e) => e.action)).toEqual(["ingested"]);
  });

  it("inbound mail on an existing conversation keeps the status a person set and marks it unread", async () => {
    const h = await harness();
    await deliverTo(h, "design", "Code thread");
    const c = (await h.service.listConversations({ mailboxId: "design" })).conversations[0]!;
    const msgId = await firstMessageId(h, "design", c.id);
    await h.service.getConversation("design", c.id); // read it
    await h.service.setStatus(alice, "design", c.id, { expectedVersion: c.version, status: "needs_response" });
    await deliverTo(h, "design", "Re: Code thread", msgId);
    const after = (await h.service.listConversations({ mailboxId: "design" })).conversations;
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: c.id, status: "needs_response", unread: true, messageCount: 2 });
    expect(await subjects(h, { view: "needs_response" })).toEqual(["Code thread"]);

    // Resolved again, it stays resolved when the next code arrives.
    await h.service.getConversation("design", c.id);
    await h.service.setStatus(alice, "design", c.id, { expectedVersion: after[0]!.version, status: "resolved" });
    await deliverTo(h, "design", "Re: Code thread", msgId);
    expect((await h.service.listConversations({ mailboxId: "design" })).conversations[0]).toMatchObject({ id: c.id, status: "resolved", unread: true, messageCount: 3 });
    expect(await subjects(h, { view: "needs_response" })).toEqual([]);
  });

  it("leaves a mailbox without the setting unchanged: new mail needs a response and reopens a resolved conversation", async () => {
    const h = await harness();
    await deliverTo(h, "hello", "Plain question");
    const c = (await h.service.listConversations({ mailboxId: "hello" })).conversations[0]!;
    expect(c).toMatchObject({ status: "needs_response", unread: true });
    await h.service.setStatus(alice, "hello", c.id, { expectedVersion: c.version, status: "resolved" });
    await deliverTo(h, "hello", "Re: Plain question", await firstMessageId(h, "hello", c.id));
    expect((await h.service.listConversations({ mailboxId: "hello" })).conversations[0]).toMatchObject({ id: c.id, status: "needs_response", unread: true });
  });
});

describe("trash", () => {
  const to = (mb: string) => `${mb}@sitblueprint.com`;
  const DAY = 86_400_000;
  const views = ["all", "unread", "needs_response", "sent", "resolved"] as const;
  const ids = async (h: Harness, q: Parameters<MailService["listConversations"]>[0]) => (await h.service.listConversations(q)).conversations.map((c) => c.id);
  const deliverOne = async (h: Harness, mb: string, subject: string, extra: Partial<Parameters<typeof mail>[0]> = {}, opts: Parameters<Harness["deliver"]>[2] = {}) => {
    await h.deliver(await mail({ from: "pat@example.org", to: to(mb), subject, ...extra }), [to(mb)], opts);
    return (await h.service.listConversations({ mailboxId: mb, q: subject })).conversations[0]!;
  };

  it("moves a conversation out of every inbox view and into Trash, for all mailboxes and its own", async () => {
    const h = await makeHarness();
    const c = await deliverOne(h, "hello", "Volunteer day");
    const kept = await deliverOne(h, "npo", "Grant");
    const trashed = await h.service.trash(alice, "hello", c.id, { expectedVersion: c.version });
    expect(trashed.trashedAt).toBeDefined();
    for (const view of views) {
      expect(await ids(h, { view })).not.toContain(c.id);
      expect(await ids(h, { view, mailboxId: "hello" })).not.toContain(c.id);
    }
    expect(await ids(h, {})).toEqual([kept.id]);
    expect(await ids(h, { view: "trash" })).toEqual([c.id]);
    expect(await ids(h, { view: "trash", mailboxId: "hello" })).toEqual([c.id]);
    expect(await ids(h, { view: "trash", mailboxId: "npo" })).toEqual([]);
    expect(await ids(h, { view: "trash", q: "volunteer" })).toEqual([c.id]);
    // Still readable from Trash, with who trashed it in its history.
    const detail = await h.service.getConversation("hello", c.id);
    expect(detail.trashedAt).toBe(trashed.trashedAt);
    expect(detail.history.at(-1)).toMatchObject({ action: "trashed", actor: { name: alice.name } });
  });

  it("restores a conversation with the status it had", async () => {
    const h = await makeHarness();
    const c = await deliverOne(h, "hello", "Question");
    const t = await h.service.trash(alice, "hello", c.id, { expectedVersion: c.version });
    const r = await h.service.restore(alice, "hello", c.id, { expectedVersion: t.version });
    expect(r.trashedAt).toBeUndefined();
    expect(r.status).toBe("needs_response");
    expect(await ids(h, { view: "needs_response" })).toEqual([c.id]);
    expect(await ids(h, { view: "trash" })).toEqual([]);
    expect((await h.service.getConversation("hello", c.id)).history.at(-1)).toMatchObject({ action: "restored" });
  });

  it("refuses a stale version, and trashing twice or restoring an inbox conversation changes nothing", async () => {
    const h = await makeHarness();
    const c = await deliverOne(h, "hello", "Twice");
    const t = await h.service.trash(alice, "hello", c.id, { expectedVersion: c.version });
    await expect(h.service.trash(alice, "hello", c.id, { expectedVersion: c.version })).rejects.toMatchObject({ code: "conflict" });
    expect(await h.service.trash(alice, "hello", c.id, { expectedVersion: t.version })).toEqual(t);
    const r = await h.service.restore(alice, "hello", c.id, { expectedVersion: t.version });
    expect(await h.service.restore(alice, "hello", c.id, { expectedVersion: r.version })).toEqual(r);
  });

  it("new mail brings a trashed conversation back to the inbox; imported history does not", async () => {
    const h = await makeHarness();
    const c = await deliverOne(h, "hello", "Follow up");
    const first = (await h.store.getConversationWithItems("hello", c.id))!.messages[0]!.rfcMessageId;
    await h.service.trash(alice, "hello", c.id, { expectedVersion: c.version });
    await h.deliver(await mail({ from: "pat@example.org", to: to("hello"), subject: "Re: Follow up", inReplyTo: first }), [to("hello")], { backfill: true });
    expect(await ids(h, { view: "trash" })).toEqual([c.id]);
    await h.deliver(await mail({ from: "pat@example.org", to: to("hello"), subject: "Re: Follow up", inReplyTo: first }), [to("hello")]);
    expect(await ids(h, { view: "trash" })).toEqual([]);
    expect((await h.service.listConversations({ view: "needs_response" })).conversations[0]).toMatchObject({ id: c.id, unread: true, messageCount: 3 });
  });

  it("replying from Trash brings the conversation back", async () => {
    const h = await makeHarness();
    const c = await deliverOne(h, "hello", "Reply from trash");
    await h.service.trash(alice, "hello", c.id, { expectedVersion: c.version });
    await h.service.reply(alice, "hello", c.id, { requestKey: key(), to: [{ address: "pat@example.org" }], cc: [], html: "Thanks!" });
    expect(await ids(h, { view: "trash" })).toEqual([]);
    expect(await ids(h, { view: "sent" })).toEqual([c.id]);
  });

  it("replying from Trash brings the conversation back even when the reply is not its newest activity", async () => {
    const h = await makeHarness();
    // Received mail stamped a little ahead of our clock, so the reply is older than the last activity.
    const ahead = new Date(h.clock.now.getTime() + 60_000).toISOString();
    const c = await deliverOne(h, "hello", "Clock skew", {}, { timestamp: ahead });
    expect(c.lastActivityAt).toBe(ahead);
    await h.service.trash(alice, "hello", c.id, { expectedVersion: c.version });
    await h.service.reply(alice, "hello", c.id, { requestKey: key(), to: [{ address: "pat@example.org" }], cc: [], html: "Thanks!" });
    expect(await ids(h, { view: "trash" })).toEqual([]);
    expect(await ids(h, {})).toEqual([c.id]);
  });

  it("purges conversations trashed 30 days ago with their rows and stored bodies, and keeps newer ones", async () => {
    const h = await makeHarness();
    const old = await deliverOne(h, "hello", "Old spam");
    const replyKey = key();
    await h.service.reply(alice, "hello", old.id, { requestKey: replyKey, to: [{ address: "pat@example.org" }], cc: [], html: "No thanks" });
    const sent = (await h.store.getAttempt(alice.sub, replyKey))!;
    const recent = await deliverOne(h, "npo", "Recent");
    const inbox = await deliverOne(h, "sponsor", "Keep me");
    const before = (await h.store.getConversationWithItems("hello", old.id))!;
    const oldNow = (await h.service.listConversations({ mailboxId: "hello" })).conversations[0]!;
    await h.service.trash(alice, "hello", old.id, { expectedVersion: oldNow.version });
    h.clock.now = new Date(h.clock.now.getTime() + 20 * DAY);
    await h.service.trash(alice, "npo", recent.id, { expectedVersion: recent.version });
    h.clock.now = new Date(h.clock.now.getTime() + 10 * DAY + 60_000);

    expect(await h.service.purgeTrash()).toEqual({ purged: 1, kept: 0 });
    // What is left is an empty tombstone: no other rows, no content.
    const left = (await h.store.getConversationWithItems("hello", old.id))!;
    expect(left.rowKeys).toEqual([]);
    expect(left.conversation).toMatchObject({ subject: "", snippet: "", participants: [], searchText: "", purgeDone: true });
    for (const m of before.messages) {
      expect(await h.blobs.get(m.body)).toBeUndefined();
      if (m.direction === "outbound") expect(await h.blobs.get(m.raw)).toBeUndefined();
      expect(await h.store.findConversationByRfcId("hello", m.rfcMessageId)).toBeUndefined();
    }
    // The send attempt keeps its key and status but none of the message; our own Message-ID row goes too.
    const attempt = (await h.store.getAttempt(alice.sub, replyKey))!;
    expect(attempt).toMatchObject({ status: sent.status, recipients: [] });
    expect(attempt.draft).toBeUndefined();
    expect(await h.store.findConversationByRfcId("hello", sent.draft!.localRfcMessageId)).toBeUndefined();
    expect(await ids(h, { view: "trash" })).toEqual([recent.id]);
    expect(await ids(h, {})).toEqual([inbox.id]);
    await expect(h.service.getConversation("hello", old.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await h.service.purgeTrash()).toEqual({ purged: 0, kept: 0 });
  });

  it("does not bring a purged conversation back when the same email is delivered or imported again", async () => {
    const h = await makeHarness();
    const raw = await mail({ from: "pat@example.org", to: to("hello"), subject: "Gone" });
    await h.deliver(raw, [to("hello")], { sesMessageId: "purgedonce000000000001" });
    const c = (await h.service.listConversations({ mailboxId: "hello" })).conversations[0]!;
    await h.service.trash(alice, "hello", c.id, { expectedVersion: c.version });
    h.clock.now = new Date(h.clock.now.getTime() + 31 * DAY);
    expect(await h.service.purgeTrash()).toEqual({ purged: 1, kept: 0 });
    await h.deliver(raw, [to("hello")], { sesMessageId: "purgedonce000000000001" });
    await h.deliver(raw, [to("hello")], { sesMessageId: "purgedonce000000000001", backfill: true });
    expect(await ids(h, {})).toEqual([]);
  });

  /** Runs `meanwhile` once, right after the purge reads a trashed conversation and before it writes. */
  function interleave(h: Harness, meanwhile: (c: ConversationRecord) => Promise<unknown>) {
    const read = h.store.getConversation.bind(h.store);
    let done = false;
    h.store.getConversation = async (mb, id) => {
      const c = await read(mb, id);
      if (!done && c?.trashedAt && !c.purgedAt) {
        done = true;
        await meanwhile(c);
      }
      return c;
    };
  }

  it("keeps a conversation that was restored after the purge read it", async () => {
    const h = await makeHarness();
    const c = await deliverOne(h, "hello", "Race");
    const body = (await h.store.getConversationWithItems("hello", c.id))!.messages[0]!.body;
    await h.service.trash(alice, "hello", c.id, { expectedVersion: c.version });
    h.clock.now = new Date(h.clock.now.getTime() + 31 * DAY);
    interleave(h, (t) => h.service.restore(alice, "hello", c.id, { expectedVersion: t.version }));
    expect(await h.service.purgeTrash()).toEqual({ purged: 0, kept: 1 });
    expect(await ids(h, {})).toEqual([c.id]);
    expect((await h.service.getConversation("hello", c.id)).messages).toHaveLength(1);
    expect(await h.blobs.get(body)).toBeDefined();
  });

  it("keeps a conversation that got new mail after the purge read it", async () => {
    const h = await makeHarness();
    const c = await deliverOne(h, "hello", "Late reply");
    const first = (await h.store.getConversationWithItems("hello", c.id))!.messages[0]!.rfcMessageId;
    await h.service.trash(alice, "hello", c.id, { expectedVersion: c.version });
    h.clock.now = new Date(h.clock.now.getTime() + 31 * DAY);
    interleave(h, async () => h.deliver(await mail({ from: "pat@example.org", to: to("hello"), subject: "Re: Late reply", inReplyTo: first }), [to("hello")]));
    expect(await h.service.purgeTrash()).toEqual({ purged: 0, kept: 1 });
    expect((await h.service.getConversation("hello", c.id)).messages).toHaveLength(2);
    expect(await ids(h, { view: "trash" })).toEqual([]);
  });

  it("finishes a purge that failed halfway on the next run, and hides the conversation meanwhile", async () => {
    const h = await makeHarness();
    const c = await deliverOne(h, "hello", "Halfway");
    await h.service.reply(alice, "hello", c.id, { requestKey: key(), to: [{ address: "pat@example.org" }], cc: [], html: "Noted" });
    const now = (await h.service.listConversations({ mailboxId: "hello" })).conversations[0]!;
    const before = (await h.store.getConversationWithItems("hello", c.id))!;
    await h.service.trash(alice, "hello", c.id, { expectedVersion: now.version });
    h.clock.now = new Date(h.clock.now.getTime() + 31 * DAY);
    const remove = h.blobs.delete.bind(h.blobs);
    let failures = 1;
    h.blobs.delete = async (ref) => {
      if (failures-- > 0) throw new Error("S3 unavailable");
      return remove(ref);
    };
    await expect(h.service.purgeTrash()).rejects.toThrow("1 conversation purge(s) failed");
    await expect(h.service.getConversation("hello", c.id)).rejects.toMatchObject({ code: "not_found" });
    for (const view of [...views, "trash"] as const) expect(await ids(h, { view })).toEqual([]);
    // A reply that arrives now starts a new conversation instead of reviving the half-purged one.
    await h.deliver(await mail({ from: "pat@example.org", to: to("hello"), subject: "Re: Halfway", inReplyTo: before.messages[0]!.rfcMessageId }), [to("hello")]);
    const fresh = (await h.service.listConversations({})).conversations;
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.id).not.toBe(c.id);

    expect(await h.service.purgeTrash()).toEqual({ purged: 1, kept: 0 });
    expect((await h.store.getConversationWithItems("hello", c.id))!.rowKeys).toEqual([]);
    for (const m of before.messages) expect(await h.blobs.get(m.body)).toBeUndefined();
    expect(await h.service.purgeTrash()).toEqual({ purged: 0, kept: 0 });
  });

  it("never lets a late SES event read before the purge put back what the purge deleted", async () => {
    const h = await makeHarness();
    const c = await deliverOne(h, "hello", "Complaint race");
    const replyKey = key();
    await h.service.reply(alice, "hello", c.id, { requestKey: replyKey, to: [{ address: "pat@example.org" }], cc: [], html: "Sent" });
    const providerId = h.transport.providerIds.at(-1)!;
    const now = (await h.service.listConversations({ mailboxId: "hello" })).conversations[0]!;
    await h.service.trash(alice, "hello", c.id, { expectedVersion: now.version });
    h.clock.now = new Date(h.clock.now.getTime() + 31 * DAY);
    // From here the clock stands still: the delivery, the event's read and the purge share one millisecond.
    const frozen = h.clock.now;
    Object.assign(h.service, { now: () => new Date(frozen) });
    expect(await h.service.applySesEvent({ eventType: "Delivery", mail: { messageId: providerId } } as SesEventDetail)).toBe("updated");
    // The event reads the attempt (with its draft), then the whole purge runs before it writes.
    const read = h.store.getAttempt.bind(h.store);
    let raced = false;
    h.store.getAttempt = async (sub, k) => {
      const a = await read(sub, k);
      if (!raced) {
        raced = true;
        expect(await h.service.purgeTrash()).toEqual({ purged: 1, kept: 0 });
      }
      return a;
    };
    const complaint = { eventType: "Complaint", complaint: {}, mail: { messageId: providerId } } as SesEventDetail;
    await expect(h.service.applySesEvent(complaint)).rejects.toThrow("send attempt changed concurrently");
    expect((await read(alice.sub, replyKey))!.draft).toBeUndefined();
    // Its retry reads the stripped attempt: the status moves, nothing is written to the conversation.
    expect(await h.service.applySesEvent(complaint)).toBe("updated");
    expect(await read(alice.sub, replyKey)).toMatchObject({ status: "complained", recipients: [] });
    expect((await read(alice.sub, replyKey))!.draft).toBeUndefined();
    expect((await h.store.getConversationWithItems("hello", c.id))!.rowKeys).toEqual([]);
  });

  it("files a reply to a purged sent message, and a late SES event for it, without bringing the conversation back", async () => {
    const h = await makeHarness();
    const c = await deliverOne(h, "hello", "Purged send");
    await h.service.reply(alice, "hello", c.id, { requestKey: key(), to: [{ address: "pat@example.org" }], cc: [], html: "Sent before the purge" });
    const providerId = h.transport.providerIds.at(-1)!;
    const now = (await h.service.listConversations({ mailboxId: "hello" })).conversations[0]!;
    await h.service.trash(alice, "hello", c.id, { expectedVersion: now.version });
    h.clock.now = new Date(h.clock.now.getTime() + 31 * DAY);
    expect(await h.service.purgeTrash()).toEqual({ purged: 1, kept: 0 });

    await h.service.applySesEvent({ eventType: "Bounce", bounce: { bounceType: "Permanent" }, mail: { messageId: providerId } });
    expect((await h.store.getConversationWithItems("hello", c.id))!.rowKeys).toEqual([]);
    await h.deliver(await mail({ from: "pat@example.org", to: to("hello"), subject: "Re: Purged send", inReplyTo: h.transport.rfcMessageId(providerId) }), [to("hello")]);
    const list = (await h.service.listConversations({})).conversations;
    expect(list).toHaveLength(1);
    expect(list[0]!.id).not.toBe(c.id);
    expect((await h.store.getConversationWithItems("hello", c.id))!.rowKeys).toEqual([]);
  });
});

describe("historical import (backfill)", () => {
  const to = (mb: string) => `${mb}@sitblueprint.com`;
  const firstMessageId = async (h: Harness, mb: string, id: string) => (await h.store.getConversationWithItems(mb, id))!.messages[0]!.rfcMessageId;

  it("files imported mail as resolved and read, outside Needs response", async () => {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "x@example.org", to: to("hello"), subject: "Old question" }), [to("hello")], { backfill: true });
    const c = (await h.service.listConversations({ mailboxId: "hello" })).conversations[0]!;
    expect(c).toMatchObject({ subject: "Old question", status: "resolved", unread: false, messageCount: 1 });
    expect((await h.service.listConversations({ view: "needs_response" })).conversations).toEqual([]);
    expect((await h.service.listConversations({ view: "unread" })).conversations).toEqual([]);
    expect((await h.service.listConversations({ q: "Old question" })).conversations.map((x) => x.id)).toEqual([c.id]);
  });

  it("never reopens or marks unread a conversation that already exists", async () => {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "x@example.org", to: to("hello"), subject: "Live thread" }), [to("hello")]);
    const live = (await h.service.listConversations({ mailboxId: "hello" })).conversations[0]!;
    expect(live).toMatchObject({ status: "needs_response", unread: true });
    const msgId = await firstMessageId(h, "hello", live.id);
    await h.deliver(await mail({ from: "x@example.org", to: to("hello"), subject: "Re: Live thread", inReplyTo: msgId }), [to("hello")], { backfill: true });
    expect((await h.service.listConversations({ mailboxId: "hello" })).conversations[0]).toMatchObject({ id: live.id, status: "needs_response", unread: true, messageCount: 2 });

    await h.service.getConversation("hello", live.id); // read it
    const read = (await h.service.listConversations({ mailboxId: "hello" })).conversations[0]!;
    await h.service.setStatus(alice, "hello", live.id, { expectedVersion: read.version, status: "resolved" });
    await h.deliver(await mail({ from: "x@example.org", to: to("hello"), subject: "Re: Live thread", inReplyTo: msgId }), [to("hello")], { backfill: true });
    expect((await h.service.listConversations({ mailboxId: "hello" })).conversations[0]).toMatchObject({ id: live.id, status: "resolved", unread: false, messageCount: 3 });
  });

  it("keeps the newest message's preview when an older message is imported into the conversation", async () => {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "x@example.org", to: to("hello"), subject: "Event", text: "See you Tuesday" }), [to("hello")]);
    const c = (await h.service.listConversations({ mailboxId: "hello" })).conversations[0]!;
    const msgId = await firstMessageId(h, "hello", c.id);
    await h.deliver(await mail({ from: "x@example.org", to: to("hello"), subject: "Re: Event", text: "Initial inquiry from March", inReplyTo: msgId }), [to("hello")], {
      backfill: true,
      timestamp: "2026-03-10T12:00:00.000Z",
    });
    const after = (await h.service.listConversations({ mailboxId: "hello" })).conversations[0]!;
    expect(after).toMatchObject({ id: c.id, messageCount: 2, lastActivityAt: c.lastActivityAt });
    expect(after.snippet).toContain("See you Tuesday");
  });

  it("imports each received message once, so the import can be rerun", async () => {
    const h = await makeHarness();
    const raw = await mail({ from: "x@example.org", to: to("npo"), subject: "Partnership" });
    await h.deliver(raw, [to("npo")], { backfill: true, sesMessageId: "importonce0000000001" });
    await h.deliver(raw, [to("npo")], { backfill: true, sesMessageId: "importonce0000000001" });
    const list = (await h.service.listConversations({ mailboxId: "npo" })).conversations;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ messageCount: 1, status: "resolved", unread: false });
  });

  it("leaves later live mail unchanged: a new reply reopens an imported conversation", async () => {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "x@example.org", to: to("sponsor"), subject: "Sponsorship" }), [to("sponsor")], { backfill: true });
    const c = (await h.service.listConversations({ mailboxId: "sponsor" })).conversations[0]!;
    await h.deliver(await mail({ from: "x@example.org", to: to("sponsor"), subject: "Re: Sponsorship", inReplyTo: await firstMessageId(h, "sponsor", c.id) }), [to("sponsor")]);
    expect((await h.service.listConversations({ mailboxId: "sponsor" })).conversations[0]).toMatchObject({ id: c.id, status: "needs_response", unread: true, messageCount: 2 });
  });
});

describe("listing", () => {
  it("pages newest-first across mailboxes without gaps or duplicates", async () => {
    const h = await makeHarness();
    const boxes = ["hello", "npo", "sponsor"];
    for (let i = 0; i < 25; i++) {
      const mb = boxes[(i * 7) % 3]!;
      await h.deliver(await mail({ from: `p${i}@example.org`, to: `${mb}@sitblueprint.com`, subject: `Topic ${i}` }), [`${mb}@sitblueprint.com`]);
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await h.service.listConversations({ limit: 7, cursor });
      seen.push(...page.conversations.map((c) => c.subject));
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(seen).toEqual(Array.from({ length: 25 }, (_, i) => `Topic ${24 - i}`));

    const filtered = await h.service.listConversations({ q: "topic 1", limit: 50 });
    expect(filtered.conversations.map((c) => c.subject).sort()).toEqual(["Topic 1", "Topic 10", "Topic 11", "Topic 12", "Topic 13", "Topic 14", "Topic 15", "Topic 16", "Topic 17", "Topic 18", "Topic 19"].sort());
    await expectError(h.service.listConversations({ cursor: "garbage" }), "invalid");
  });

  /** A stored conversation, written straight to the store so a test controls its activity time and state. */
  function stored(mailboxId: string, n: number, over: Partial<ConversationRecord> = {}): ConversationRecord {
    const at = over.lastActivityAt ?? new Date(Date.UTC(2026, 11, 1) + n * 1000).toISOString();
    return {
      mailboxId,
      id: `${String(n).padStart(9, "0")}${"a".repeat(12)}`,
      subject: `Conversation ${n}`,
      participants: [{ address: `p${n}@example.org` }],
      snippet: "",
      lastActivityAt: at,
      lastDirection: "inbound",
      messageCount: 1,
      status: "needs_response",
      unread: false,
      version: 1,
      flags: [],
      searchText: `conversation ${n}`,
      createdAt: at,
      ...over,
    };
  }

  async function seed(h: Harness, rows: ConversationRecord[]): Promise<void> {
    for (let i = 0; i < rows.length; i += 100) await h.store.transact(rows.slice(i, i + 100).map((c) => conversationPut(c, 0)));
  }

  /** The order the API promises: newest activity first, then conversation id, then mailbox, all descending. */
  const newestFirst = (a: ConversationRecord, b: ConversationRecord) =>
    -(a.lastActivityAt.localeCompare(b.lastActivityAt) || a.id.localeCompare(b.id) || a.mailboxId.localeCompare(b.mailboxId));

  async function everyPage(h: Harness, q: Parameters<Harness["service"]["listConversations"]>[0], maxPages = 500): Promise<string[]> {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await h.service.listConversations({ ...q, cursor });
      seen.push(...page.conversations.map((c) => `${c.mailboxId}/${c.id}`));
      cursor = page.nextCursor;
      if (cursor !== undefined) expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    } while (cursor && ++pages < maxPages);
    expect(cursor).toBeUndefined();
    return seen;
  }

  it("breaks activity ties by conversation id, then mailbox, across page boundaries", async () => {
    const h = await makeHarness();
    const same = { lastActivityAt: "2026-12-01T12:00:00.000Z" };
    const rows = [stored("hello", 5, same), stored("npo", 5, same), stored("sponsor", 7, same), stored("design", 3, same), stored("hello", 9, { lastActivityAt: "2026-12-01T13:00:00.000Z" }), stored("npo", 1)];
    await seed(h, rows);
    const expected = [...rows].sort(newestFirst).map((c) => `${c.mailboxId}/${c.id}`);
    expect(expected.slice(0, 5)).toEqual([
      "hello/000000009aaaaaaaaaaaa",
      "sponsor/000000007aaaaaaaaaaaa",
      "npo/000000005aaaaaaaaaaaa",
      "hello/000000005aaaaaaaaaaaa",
      "design/000000003aaaaaaaaaaaa",
    ]);
    for (const limit of [1, 2, 3, 6, 7]) expect(await everyPage(h, { limit })).toEqual(expected);
  });

  it("filters by view, mailbox and search like one global newest-first list, whatever the page size", async () => {
    const h = await makeHarness();
    let seedValue = 7;
    const rand = () => ((seedValue = (seedValue * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
    const statuses = ["needs_response", "waiting", "resolved"] as const;
    // Mailbox "retired" is no longer configured: its rows must never be listed.
    const rows = Array.from({ length: 160 }, (_, n) =>
      stored(pick(["hello", "npo", "sponsor", "design", "retired"]), n, {
        // Few distinct times, so ties are common.
        lastActivityAt: `2026-12-01T10:${String(Math.floor(rand() * 20)).padStart(2, "0")}:00.000Z`,
        status: pick(statuses),
        unread: rand() < 0.4,
        ...(rand() < 0.3 ? { lastOutboundAt: "2026-12-01T09:00:00.000Z" } : {}),
        searchText: `conversation ${n} ${pick(["alpha", "beta", "gamma"])}`,
      }),
    );
    await seed(h, rows);
    const configured = new Set(["hello", "npo", "sponsor", "design"]);
    const views = ["all", "unread", "needs_response", "sent", "resolved"] as const;
    const inView = (c: ConversationRecord, view: (typeof views)[number]) =>
      view === "all" ? true : view === "unread" ? c.unread : view === "sent" ? Boolean(c.lastOutboundAt) : c.status === view;
    for (let trial = 0; trial < 40; trial++) {
      const mailboxId = pick([undefined, undefined, "hello", "npo", "sponsor", "design"]);
      const view = pick(views);
      const q = pick([undefined, undefined, "alpha", "BETA "]);
      const limit = 1 + Math.floor(rand() * 12);
      const expected = rows
        .filter((c) => configured.has(c.mailboxId) && (!mailboxId || c.mailboxId === mailboxId) && inView(c, view) && (!q || c.searchText.includes(q.trim().toLowerCase())))
        .sort(newestFirst)
        .map((c) => `${c.mailboxId}/${c.id}`);
      expect([trial, await everyPage(h, { mailboxId, view, q, limit })]).toEqual([trial, expected]);
    }
  });

  it("a status change moves a conversation between views at once, in every mailbox scope", async () => {
    const h = await makeHarness();
    for (const [mb, subject] of [["hello", "One"], ["npo", "Two"], ["hello", "Three"]] as const) {
      await h.deliver(await mail({ from: "x@example.org", to: `${mb}@sitblueprint.com`, subject }), [`${mb}@sitblueprint.com`]);
    }
    const subjects = async (q: Parameters<Harness["service"]["listConversations"]>[0]) => (await h.service.listConversations(q)).conversations.map((c) => c.subject);
    expect(await subjects({ view: "needs_response" })).toEqual(["Three", "Two", "One"]);
    expect(await subjects({ view: "resolved" })).toEqual([]);
    const one = (await h.service.listConversations({ q: "one" })).conversations[0]!;
    const resolved = await h.service.setStatus(alice, "hello", one.id, { expectedVersion: one.version, status: "resolved" });
    expect(await subjects({ view: "needs_response" })).toEqual(["Three", "Two"]);
    expect(await subjects({ view: "resolved" })).toEqual(["One"]);
    expect(await subjects({ mailboxId: "hello", view: "resolved" })).toEqual(["One"]);
    expect(await subjects({ mailboxId: "npo", view: "resolved" })).toEqual([]);
    expect(await subjects({})).toEqual(["Three", "Two", "One"]);
    await h.service.setStatus(alice, "hello", one.id, { expectedVersion: resolved.version, status: "waiting" });
    expect(await subjects({ view: "resolved" })).toEqual([]);
    expect(await subjects({ view: "needs_response" })).toEqual(["Three", "Two"]);
    expect(await subjects({ mailboxId: "hello" })).toEqual(["Three", "One"]);
  });

  it("lists nothing, without a cursor, for an empty store, an empty mailbox and a mailbox that is not connected", async () => {
    const h = await makeHarness();
    for (const view of ["all", "unread", "needs_response", "sent", "resolved"] as const) {
      expect(await h.service.listConversations({ view })).toEqual({ conversations: [] });
    }
    await h.deliver(await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Only hello" }), ["hello@sitblueprint.com"]);
    expect(await h.service.listConversations({ mailboxId: "sponsor" })).toEqual({ conversations: [] });
    expect(await h.service.listConversations({ mailboxId: "gmail" })).toEqual({ conversations: [] });
    expect(await h.service.listConversations({ view: "resolved", q: "only" })).toEqual({ conversations: [] });
  });

  it("keeps reading past newer conversations that do not match instead of returning an empty page", async () => {
    const h = await makeHarness();
    const busy = Array.from({ length: 600 }, (_, n) => stored("hello", 1000 + n));
    await seed(h, [...busy, stored("npo", 1, { unread: true })]);
    const page = await h.service.listConversations({ view: "unread", limit: 10 });
    expect(page).toEqual({ conversations: [expect.objectContaining({ mailboxId: "npo", id: "000000001aaaaaaaaaaaa" })] });
  });

  it("bounds the work per request; a page cut short by it still carries a cursor that leads on", async () => {
    const h = await makeHarness();
    const busy = Array.from({ length: 2100 }, (_, n) => stored(n % 2 ? "hello" : "npo", 10 + n));
    await seed(h, [...busy, stored("sponsor", 1, { lastOutboundAt: "2026-12-01T00:00:00.000Z" })]);
    const first = await h.service.listConversations({ view: "sent", limit: 5 });
    expect(first.conversations).toEqual([]);
    expect(first.nextCursor).toBeDefined();
    const second = await h.service.listConversations({ view: "sent", limit: 5, cursor: first.nextCursor });
    expect(second).toEqual({ conversations: [expect.objectContaining({ mailboxId: "sponsor", id: "000000001aaaaaaaaaaaa" })] });
  });

  it("accepts a cursor only from a list of the same partition", async () => {
    const h = await makeHarness();
    await seed(h, [stored("hello", 1), stored("hello", 2, { status: "resolved" }), stored("hello", 3, { status: "resolved" }), stored("npo", 4)]);
    const all = await h.service.listConversations({ limit: 1 });
    const resolved = await h.service.listConversations({ view: "resolved", limit: 1 });
    const hello = await h.service.listConversations({ mailboxId: "hello", limit: 1 });
    expect([all.nextCursor, resolved.nextCursor, hello.nextCursor].every((c) => typeof c === "string")).toBe(true);
    // "All" and "Unread" read the same partition, so their cursors are interchangeable.
    expect((await h.service.listConversations({ view: "unread", cursor: all.nextCursor })).conversations).toEqual([]);
    await expectError(h.service.listConversations({ view: "resolved", cursor: all.nextCursor }), "invalid");
    await expectError(h.service.listConversations({ cursor: resolved.nextCursor }), "invalid");
    await expectError(h.service.listConversations({ mailboxId: "npo", cursor: hello.nextCursor }), "invalid");
    const forge = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    await expectError(h.service.listConversations({ cursor: forge({ p: "ALL", b: "" }) }), "invalid");
    await expectError(h.service.listConversations({ cursor: forge({ p: "ALL", b: "x".repeat(301) }) }), "invalid");
    await expectError(h.service.listConversations({ cursor: forge({ p: "ALL", b: "z", extra: 1 }) }), "invalid");
    await expectError(h.service.listConversations({ cursor: forge(["ALL", "z"]) }), "invalid");
    await expectError(h.service.listConversations({ cursor: forge(null) }), "invalid");
    expect((await h.service.listConversations({ cursor: forge({ p: "ALL", b: "2026-12-01T00:00:03.000Z" }) })).conversations.map((c) => c.id)).toEqual([
      "000000002aaaaaaaaaaaa",
      "000000001aaaaaaaaaaaa",
    ]);
  });
});

describe("delivery events", () => {
  it("tracks delivery, bounces, and reconciles an unknown send through its Message-ID", async () => {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Events" }), ["hello@sitblueprint.com"]);
    const [c] = (await h.service.listConversations({})).conversations;
    const ok = await h.service.reply(alice, "hello", c!.id, { requestKey: key(), to: [{ address: "x@example.org" }], cc: [], html: "One" });
    const providerId = (await h.store.getAttempt(alice.sub, ok.attempt.requestKey))!.providerMessageId!;
    expect(await h.service.applySesEvent({ eventType: "Delivery", mail: { messageId: providerId } })).toBe("updated");
    expect((await h.service.sendAttempt(alice, ok.attempt.requestKey)).status).toBe("delivered");
    expect(await h.service.applySesEvent({ eventType: "Send", mail: { messageId: providerId } })).toBe("ignored");
    await h.service.applySesEvent({ eventType: "Bounce", bounce: { bounceType: "Permanent" }, mail: { messageId: providerId } });
    expect((await h.service.sendAttempt(alice, ok.attempt.requestKey)).status).toBe("bounced");
    const detail = await h.service.getConversation("hello", c!.id);
    expect(detail.messages.at(-1)!.sendStatus).toBe("bounced");
    expect(detail.history.at(-1)).toMatchObject({ action: "send_failed", detail: "Delivery bounced" });

    h.transport.next.push({ kind: "unknown", message: "timeout" });
    const unknown = await h.service.reply(alice, "hello", c!.id, { requestKey: key(), to: [{ address: "x@example.org" }], cc: [], html: "Two" });
    const ourId = (await simpleParser(h.transport.calls.at(-1)!.raw)).messageId!;
    const res = await h.service.applySesEvent({
      eventType: "Delivery",
      mail: { messageId: "late-provider-id", source: "hello@sitblueprint.com", headers: [{ name: "Message-ID", value: ourId }] },
    });
    expect(res).toBe("updated");
    expect((await h.service.sendAttempt(alice, unknown.attempt.requestKey)).status).toBe("delivered");
    // From our mailbox with a Message-ID no send stored: thrown, so it is retried and then dead-lettered.
    await expect(
      h.service.applySesEvent({
        eventType: "Delivery",
        mail: { messageId: "early-provider-id", source: "hello@sitblueprint.com", headers: [{ name: "Message-ID", value: "<not-yet-recorded@sitblueprint.com>" }] },
      }),
    ).rejects.toThrow(/cannot be placed/);
  });
});

describe("threading", () => {
  it("a follow-up before any answer refers to the Message-ID the recipient received (the SES one)", async () => {
    const h = await makeHarness();
    const first = await h.service.compose(alice, { mailboxId: "sponsor", requestKey: key(), subject: "Sponsorship 2027", to: [{ address: "lead@company.example.org" }], cc: [], html: "Hello" });
    const received = h.transport.rfcMessageId(h.transport.providerIds[0]!);
    expect(received).toMatch(/^<0100[0-9a-f]+-000000@email\.amazonses\.com>$/);
    await h.service.reply(bob, "sponsor", first.conversation.id, { requestKey: key(), to: [{ address: "lead@company.example.org" }], cc: [], html: "Following up" });
    const followUp = await simpleParser(h.transport.calls[1]!.raw);
    expect(followUp.inReplyTo).toBe(received);
    expect(followUp.references).toBe(received);
    // The answer to the follow-up joins the same conversation through the follow-up's SES Message-ID.
    await h.deliver(
      await mail({ from: "lead@company.example.org", to: "sponsor@sitblueprint.com", subject: "Re: Sponsorship 2027", inReplyTo: h.transport.rfcMessageId(h.transport.providerIds[1]!) }),
      ["sponsor@sitblueprint.com"],
    );
    expect((await h.service.listConversations({})).conversations).toMatchObject([{ id: first.conversation.id, messageCount: 3 }]);
  });

  it("joins a thread Blueprint was copied into midway, through References", async () => {
    const h = await makeHarness();
    // Pat <m1> wrote to Sam only. Sam answered and copied hello <m2>. Pat then answered <m1> and copied hello <m3>.
    const m1 = "<m1@partner.example.org>";
    await h.deliver(await mail({ from: "sam@partner.example.org", to: "pat@partner.example.org", cc: "hello@sitblueprint.com", subject: "Re: Plans", messageId: "<m2@partner.example.org>", inReplyTo: m1, references: m1 }), ["hello@sitblueprint.com"]);
    await h.deliver(await mail({ from: "pat@partner.example.org", to: "sam@partner.example.org", cc: "hello@sitblueprint.com", subject: "Re: Plans", messageId: "<m3@partner.example.org>", inReplyTo: m1, references: m1 }), ["hello@sitblueprint.com"]);
    expect((await h.service.listConversations({})).conversations).toMatchObject([{ messageCount: 2 }]);
  });

  it("keeps out-of-order arrivals in one conversation and still stores the earlier message", async () => {
    const h = await makeHarness();
    const [r1, r2, r3] = ["<r1@partner.example.org>", "<r2@partner.example.org>", "<r3@partner.example.org>"];
    await h.deliver(await mail({ from: "pat@partner.example.org", to: "hello@sitblueprint.com", subject: "Re: Plans", messageId: r3, inReplyTo: r2, references: `${r1} ${r2}` }), ["hello@sitblueprint.com"]);
    expect((await h.deliver(await mail({ from: "pat@partner.example.org", to: "hello@sitblueprint.com", subject: "Plans", messageId: r1 }), ["hello@sitblueprint.com"])).stored).toEqual(["hello"]);
    await h.deliver(await mail({ from: "sam@partner.example.org", to: "hello@sitblueprint.com", subject: "Re: Plans", messageId: r2, inReplyTo: r1, references: r1 }), ["hello@sitblueprint.com"]);
    const list = (await h.service.listConversations({})).conversations;
    expect(list).toMatchObject([{ messageCount: 3 }]);
    // A second delivery of r1 is still a duplicate.
    expect((await h.deliver(await mail({ from: "pat@partner.example.org", to: "hello@sitblueprint.com", subject: "Plans", messageId: r1 }), ["hello@sitblueprint.com"])).skipped).toEqual(["hello"]);
  });

  it("matches a reply to an SES Message-ID from another region's domain through the provider ID", async () => {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Regions" }), ["hello@sitblueprint.com"]);
    const [c] = (await h.service.listConversations({})).conversations;
    await h.service.reply(alice, "hello", c!.id, { requestKey: key(), to: [{ address: "x@example.org" }], cc: [], html: "Hi" });
    await h.deliver(
      await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Re: Regions", inReplyTo: `<${h.transport.providerIds[0]}@eu-west-1.amazonses.com>` }),
      ["hello@sitblueprint.com"],
    );
    expect((await h.service.listConversations({})).conversations).toMatchObject([{ id: c!.id, messageCount: 3 }]);
  });
});

describe("send recovery", () => {
  async function setup() {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "Pat Lee <pat@partner.example.org>", to: "hello@sitblueprint.com", subject: "Recovery" }), ["hello@sitblueprint.com"]);
    const [c] = (await h.service.listConversations({})).conversations;
    return { h, c: c! };
  }

  /** The SES event for the i-th send, as the configuration set publishes it. */
  async function eventFor(h: Harness, i: number, eventType: string, opts: { headers?: boolean } = {}): Promise<SesEventDetail> {
    const call = h.transport.calls[i]!;
    const ourId = (await simpleParser(call.raw)).messageId!;
    const tags = Object.fromEntries(Object.entries(call.tags ?? {}).map(([k, v]) => [k, [v]]));
    return {
      eventType,
      mail: {
        messageId: h.transport.providerIds[i]!,
        source: call.from,
        ...(opts.headers === false ? {} : { headers: [{ name: "Message-ID", value: ourId }] }),
        tags: { "ses:configuration-set": ["blueprint-mail"], ...tags },
      },
    };
  }
  const req = (html: string) => ({ requestKey: key(), to: [{ address: "pat@partner.example.org" }], cc: [], html });

  it("records a reply whose api process died after SES accepted it, from the later SES event", async () => {
    const { h, c } = await setup();
    h.transport.crashAfterSend = true;
    const r = req("Sent, then the process died");
    await expect(h.service.reply(alice, "hello", c.id, r)).rejects.toThrow(/Simulated crash/);
    h.transport.crashAfterSend = false;
    // While the attempt is fresh a retry is refused as in progress, and nothing is sent again.
    await expectError(h.service.reply(alice, "hello", c.id, r), "send_in_progress");

    expect(await h.service.applySesEvent(await eventFor(h, 0, "Delivery"))).toBe("updated");
    const detail = await h.service.getConversation("hello", c.id);
    expect(detail).toMatchObject({ messageCount: 2, status: "waiting", lastDirection: "outbound" });
    expect(detail.messages.at(-1)).toMatchObject({ direction: "outbound", sendStatus: "delivered", sentBy: { name: "Alice Ng" }, text: "Sent, then the process died" });
    expect(detail.history.at(-1)).toMatchObject({ action: "replied", actor: { name: "Alice Ng" } });
    expect((await h.service.sendAttempt(alice, r.requestKey)).status).toBe("delivered");

    // Repeating the event or the request changes nothing and sends nothing.
    expect(await h.service.applySesEvent(await eventFor(h, 0, "Delivery"))).toBe("ignored");
    expect((await h.service.reply(alice, "hello", c.id, r)).attempt.status).toBe("delivered");
    expect(h.transport.calls).toHaveLength(1);
    expect((await h.service.getConversation("hello", c.id)).messages).toHaveLength(2);
  });

  it("records a composed conversation whose api process died after SES accepted it", async () => {
    const h = await makeHarness();
    h.transport.crashAfterSend = true;
    const r = { mailboxId: "sponsor", requestKey: key(), subject: "Sponsorship 2027", to: [{ address: "lead@company.example.org" }], cc: [], html: "Hello" };
    await expect(h.service.compose(alice, r)).rejects.toThrow(/Simulated crash/);
    h.transport.crashAfterSend = false;
    expect(await h.service.applySesEvent(await eventFor(h, 0, "Send"))).toBe("updated");
    const [sent] = (await h.service.listConversations({ view: "sent" })).conversations;
    expect(sent).toMatchObject({ mailboxId: "sponsor", subject: "Sponsorship 2027", status: "waiting", messageCount: 1 });
    expect((await h.service.getConversation("sponsor", sent!.id)).messages[0]).toMatchObject({ sendStatus: "accepted", text: "Hello" });
  });

  it("finds a crashed send by its message tag when the event carries no Message-ID header", async () => {
    const { h, c } = await setup();
    h.transport.crashAfterSend = true;
    await expect(h.service.reply(alice, "hello", c.id, req("Tagged"))).rejects.toThrow(/Simulated crash/);
    h.transport.crashAfterSend = false;
    expect(Object.keys(h.transport.calls[0]!.tags ?? {})).toEqual(["blueprint-message"]);
    expect(await h.service.applySesEvent(await eventFor(h, 0, "Send", { headers: false }))).toBe("updated");
    expect(await h.service.getConversation("hello", c.id)).toMatchObject({ messageCount: 2, status: "waiting" });
  });

  it("a stale attempt whose process died reads as unknown on retry and is not sent again", async () => {
    const { h, c } = await setup();
    h.transport.crashAfterSend = true;
    const r = req("Maybe");
    await expect(h.service.reply(alice, "hello", c.id, r)).rejects.toThrow(/Simulated crash/);
    h.transport.crashAfterSend = false;
    h.clock.now = new Date(h.clock.now.getTime() + 3 * 60_000);
    const again = await h.service.reply(alice, "hello", c.id, r);
    expect(again.attempt.status).toBe("unknown");
    expect(again.conversation).toMatchObject({ id: c.id, subject: "Recovery" });
    expect(h.transport.calls).toHaveLength(1);
  });

  it("an unknown send confirmed later by SES moves the conversation to waiting, like a normal send", async () => {
    const { h, c } = await setup();
    h.transport.next.push({ kind: "unknown", message: "timeout" });
    const unknown = await h.service.reply(alice, "hello", c.id, req("Unconfirmed"));
    expect(unknown.attempt.status).toBe("unknown");
    expect(unknown.conversation.status).toBe("needs_response");
    expect(await h.service.applySesEvent(await eventFor(h, 0, "Delivery"))).toBe("updated");
    expect(await h.service.getConversation("hello", c.id)).toMatchObject({ status: "waiting", messageCount: 2 });

    // When the correspondent wrote again in between, the conversation still needs a response.
    h.transport.next.push({ kind: "unknown", message: "timeout" });
    await h.service.reply(alice, "hello", c.id, req("Unconfirmed again"));
    const firstInbound = (await h.store.getConversationWithItems("hello", c.id))!.messages.find((m) => m.direction === "inbound")!;
    await h.deliver(
      await mail({ from: "pat@partner.example.org", to: "hello@sitblueprint.com", subject: "Re: Recovery", inReplyTo: firstInbound.rfcMessageId }),
      ["hello@sitblueprint.com"],
    );
    expect(await h.service.applySesEvent(await eventFor(h, 1, "Delivery"))).toBe("updated");
    expect(await h.store.getConversation("hello", c.id)).toMatchObject({ status: "needs_response", messageCount: 4 });
  });

  it("an SES event that arrives while the api is still sending records the message exactly once", async () => {
    const { h, c } = await setup();
    h.transport.during = async (_input, providerId) => {
      const i = h.transport.calls.length - 1;
      const event = await eventFor(h, i, "Send");
      expect(event.mail?.messageId).toBe(providerId);
      expect(await h.service.applySesEvent(event)).toBe("updated");
    };
    const res = await h.service.reply(alice, "hello", c.id, req("Raced"));
    h.transport.during = undefined;
    expect(res.attempt.status).toBe("accepted");
    const detail = await h.service.getConversation("hello", c.id);
    expect(detail.messages.filter((m) => m.direction === "outbound")).toHaveLength(1);
    expect(detail).toMatchObject({ messageCount: 2, status: "waiting" });
    expect(detail.history.filter((e) => e.action === "replied")).toHaveLength(1);
    expect(await h.service.applySesEvent(await eventFor(h, 0, "Delivery"))).toBe("updated");
    expect((await h.service.sendAttempt(alice, res.attempt.requestKey)).status).toBe("delivered");
  });

  it("dead-letters only an event it cannot place, and logs it with metadata", async () => {
    const h = await makeHarness();
    const warn = vi.spyOn(logger, "warn");
    // Not ours at all (another sender, no Blueprint Mail tag): ignored.
    expect(await h.service.applySesEvent({ eventType: "Delivery", mail: { messageId: "0100other-000000", source: "someone@example.org" } })).toBe("ignored");
    // From our mailbox but matching no recorded send.
    await expect(
      h.service.applySesEvent({
        eventType: "Delivery",
        mail: { messageId: "0100lost-000000", source: "hello@sitblueprint.com", headers: [{ name: "Message-ID", value: "<never-sent@sitblueprint.com>" }] },
      }),
    ).rejects.toThrow(/cannot be placed/);
    expect(warn).toHaveBeenCalledWith("SES event cannot be placed", expect.objectContaining({ eventType: "Delivery", providerMessageId: "0100lost-000000", mailboxId: "hello" }));
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toMatch(/never-sent|@sitblueprint\.com/);
    warn.mockRestore();
  });
});

describe("rich text replies", () => {
  it("sends sanitized HTML with a plain-text alternative and inline images", async () => {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Rich reply" }), ["hello@sitblueprint.com"]);
    const [c] = (await h.service.listConversations({})).conversations;
    const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const html =
      '<p onclick="x()">Hi <strong>Pat</strong>,</p><ul><li>One</li><li>Two</li></ul>' +
      '<p><a href="https://sitblueprint.com/apply">Apply here</a> <a href="javascript:alert(1)">bad</a></p>' +
      `<script>alert(1)</script><iframe src="https://evil.example.org"></iframe><img src="${pixel}" alt="logo"><img src="http://plain.example.org/a.png">`;
    const res = await h.service.reply(alice, "hello", c!.id, { requestKey: key(), to: [{ address: "x@example.org" }], cc: [], html });
    expect(res.attempt.status).toBe("accepted");

    // skipImageLinks keeps cid: references instead of turning them back into data URLs.
    const sent = await simpleParser(h.transport.calls[0]!.raw, { skipImageLinks: true });
    expect(sent.html).toContain("<strong>Pat</strong>");
    expect(sent.html).toContain('href="https://sitblueprint.com/apply"');
    expect(sent.html).not.toMatch(/onclick|script|iframe|javascript:|plain\.example/);
    // The data-URL logo travels as an inline attachment referenced by cid.
    expect(sent.html).toMatch(/src="cid:/);
    expect(sent.attachments.map((a) => [a.contentType, a.contentDisposition, a.related])).toEqual([["image/png", "inline", true]]);
    expect(sent.html).toContain(`src="cid:${sent.attachments[0]!.cid}"`);
    expect(sent.text).toContain("- One");
    expect(sent.text).toContain("Apply here (https://sitblueprint.com/apply)");

    const out = (await h.service.getConversation("hello", c!.id)).messages.at(-1)!;
    expect(out.html).toContain("<strong>Pat</strong>");
    expect(out.html).not.toMatch(/script|onclick/);
    expect(out.text).toContain("Hi Pat,");
  });

  it("quotes the answered message below the reply when asked", async () => {
    const h = await makeHarness();
    await h.deliver(
      await mail({ from: "Pat Lee <pat@partner.example.org>", to: "hello@sitblueprint.com", subject: "Quote me", text: "Line one\nLine <two>\n\nSecond paragraph" }),
      ["hello@sitblueprint.com"],
      { timestamp: "2026-12-08T21:05:00.000Z" },
    );
    const [c] = (await h.service.listConversations({})).conversations;
    await h.service.reply(alice, "hello", c!.id, { requestKey: key(), to: [{ address: "pat@partner.example.org" }], cc: [], html: "<p>Thanks!</p>", quotePrevious: true });
    const sent = await simpleParser(h.transport.calls[0]!.raw);
    expect(sent.text).toContain("Thanks!\n\nOn Dec 8, 2026, 4:05 PM, Pat Lee <pat@partner.example.org> wrote:\n> Line one\n> Line <two>\n>\n> Second paragraph");
    expect(sent.html).toContain('<div class="gmail_quote">');
    const stored = (await h.service.getConversation("hello", c!.id)).messages.find((m) => m.direction === "outbound")!;
    expect(stored.html).toContain('<div data-quoted="true">');
    expect(sent.html).toContain("Line &lt;two&gt;");
    expect(sent.html).not.toContain("<two>");
    // Without the flag nothing is quoted.
    await h.service.reply(alice, "hello", c!.id, { requestKey: key(), to: [{ address: "pat@partner.example.org" }], cc: [], html: "<p>Again</p>" });
    expect((await simpleParser(h.transport.calls[1]!.raw)).text).not.toContain("wrote:");
  });

  it("never lets a member's name break the From header", async () => {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Names" }), ["hello@sitblueprint.com"]);
    const [c] = (await h.service.listConversations({})).conversations;
    const eve = { sub: "sub-eve", email: "eve@example.org", name: 'Eve "Admin"\r\nBcc: spy@example.org <x@y>' };
    await h.service.reply(eve, "hello", c!.id, { requestKey: key(), to: [{ address: "x@example.org" }], cc: [], html: "<p>Hi</p>" });
    const raw = h.transport.calls[0]!.raw.toString("utf8");
    const header = raw.slice(0, raw.indexOf("\r\n\r\n"));
    expect(header).not.toMatch(/^bcc:/im);
    const sent = await simpleParser(h.transport.calls[0]!.raw);
    expect(sent.from?.value).toEqual([{ address: "hello@sitblueprint.com", name: "Eve Admin Bcc spy example.org x y (Stevens Blueprint)" }]);
    expect(h.transport.calls[0]!.recipients).toEqual(["x@example.org"]);
    // A blank name falls back to the mailbox name alone.
    await h.service.reply({ ...eve, name: "  \u0000 " }, "hello", c!.id, { requestKey: key(), to: [{ address: "x@example.org" }], cc: [], html: "<p>Hi</p>" });
    expect((await simpleParser(h.transport.calls[1]!.raw)).from?.text).toBe('"Stevens Blueprint" <hello@sitblueprint.com>');
  });

  it("puts the organisation, not the mailbox, after the sender's name, and the organisation alone without a sender", async () => {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "Pat Lee <pat@partner.example.org>", to: "design@sitblueprint.com", subject: "Logo" }), ["design@sitblueprint.com"]);
    const [c] = (await h.service.listConversations({})).conversations;
    // The design mailbox's display name is "Stevens Blueprint Design"; the From name uses the organisation.
    expect((await h.service.getConversation("design", c!.id, rosa)).replyDefaults.from).toEqual({ address: "design@sitblueprint.com", name: "Rosa Diaz (Stevens Blueprint)" });
    expect((await h.service.getConversation("design", c!.id)).replyDefaults.from).toEqual({ address: "design@sitblueprint.com", name: "Stevens Blueprint" });
    await h.service.reply(rosa, "design", c!.id, { requestKey: key(), to: [{ address: "pat@partner.example.org" }], cc: [], html: "<p>Hi</p>" });
    expect((await simpleParser(h.transport.calls[0]!.raw)).from?.text).toBe('"Rosa Diaz (Stevens Blueprint)" <design@sitblueprint.com>');
    expect(h.transport.calls[0]!.from).toBe('"Rosa Diaz (Stevens Blueprint)" <design@sitblueprint.com>');
  });

  it("uses the configured organisation name, and never repeats it when the sender's name already contains it", async () => {
    const h = await makeHarness({ senderOrganization: "Example Club" });
    await h.deliver(await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Club" }), ["hello@sitblueprint.com"]);
    const [c] = (await h.service.listConversations({})).conversations;
    expect((await h.service.getConversation("hello", c!.id)).replyDefaults.from.name).toBe("Example Club");
    expect((await h.service.getConversation("hello", c!.id, rosa)).replyDefaults.from.name).toBe("Rosa Diaz (Example Club)");
    const send = (name: string) => h.service.reply({ ...rosa, name }, "hello", c!.id, { requestKey: key(), to: [{ address: "x@example.org" }], cc: [], html: "<p>Hi</p>" });
    await send("Rosa Diaz");
    await send("Example Club Treasurer");
    // "Stevens Blueprint" is only the default; with another organisation configured it is an ordinary name.
    await send("Stevens Blueprint");
    const froms = await Promise.all(h.transport.calls.map(async (call) => (await simpleParser(call.raw)).from?.text));
    expect(froms).toEqual([
      '"Rosa Diaz (Example Club)" <hello@sitblueprint.com>',
      '"Example Club" <hello@sitblueprint.com>',
      '"Stevens Blueprint (Example Club)" <hello@sitblueprint.com>',
    ]);
  });

  it("refuses an empty or oversized message", async () => {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Empty" }), ["hello@sitblueprint.com"]);
    const [c] = (await h.service.listConversations({})).conversations;
    const send = (html: string) => h.service.reply(alice, "hello", c!.id, { requestKey: key(), to: [{ address: "x@example.org" }], cc: [], html });
    await expectError(send("<p><br></p>"), "invalid");
    await expectError(send(`<p>${"a".repeat(200_001)}</p>`), "invalid");
    expect(h.transport.calls).toHaveLength(0);
  });
});

describe("HTTP boundary validation", () => {
  async function setup() {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Boundary" }), ["hello@sitblueprint.com"]);
    const [c] = (await h.service.listConversations({})).conversations;
    const call = async (method: string, path: string, body?: unknown, query: Record<string, string> = {}) => {
      const res = await handleApi({ method, path, query, body: body === undefined ? undefined : JSON.stringify(body) }, alice, h.service);
      return { status: res.status, message: (res.body as { error?: { message: string } }).error?.message };
    };
    return { h, c: c!, call };
  }
  const reply = (c: { id: string }) => `/api/mailboxes/hello/conversations/${c.id}/reply`;
  const good = () => ({ requestKey: key(), to: [{ address: "x@example.org" }], cc: [], html: "<p>Hi</p>" });

  it("refuses malformed send bodies with 422 and a message naming the field, and sends nothing", async () => {
    const { h, c, call } = await setup();
    const cases: [unknown, string | RegExp][] = [
      [{ ...good(), requestKey: "nope" }, "requestKey must be a UUID."],
      [{ ...good(), to: [{ address: "a@example.org\r\nBcc: x@example.org" }] }, /^Invalid To address: /],
      [{ ...good(), to: [] }, "Add at least one recipient."],
      [{ ...good(), to: "a@example.org" }, "To must be a list."],
      [{ ...good(), cc: [{ address: 5 }] }, /^Invalid Cc address/],
      [{ ...good(), html: undefined }, "The message is empty."],
      [{ ...good(), html: { text: "x" } }, "The message is empty."],
      [{ ...good(), quotePrevious: "yes" }, "quotePrevious must be true or false."],
      [{ ...good(), attachments: [{ filename: 7, contentBase64: "aGk=" }] }, "Attachment file names must be text."],
      [{ ...good(), attachments: [{ filename: "a.txt", contentBase64: "not base64!" }] }, "Attachment content must be base64."],
      [{ ...good(), attachments: "a.txt" }, "attachments must be a list."],
      [{ ...good(), expectedLatestMessageId: "not-an-id" }, "expectedLatestMessageId must be the id of a message in this conversation."],
    ];
    for (const [body, message] of cases) {
      const res = await call("POST", reply(c), body);
      expect([res.status, res.message]).toEqual([422, expect.stringMatching(message instanceof RegExp ? message : `^${message.replace(/[.()]/g, "\\$&")}$`)]);
    }
    expect((await call("POST", "/api/compose", { ...good(), mailboxId: "sponsor", subject: "Two\nlines" })).message).toBe("Subject is required (one line, up to 300 characters).");
    expect((await call("POST", "/api/compose", { ...good(), mailboxId: "sponsor" })).message).toBe("Subject is required (one line, up to 300 characters).");
    expect(h.transport.calls).toHaveLength(0);
    // Product rules stay in the service and keep their messages.
    expect((await call("POST", reply(c), { ...good(), html: "<p> </p><script>alert(1)</script>" })).message).toBe("The message is empty.");
    expect(await call("POST", reply(c), good())).toMatchObject({ status: 200 });
  });

  it("refuses malformed state, signature, template and list input", async () => {
    const { c, call } = await setup();
    const status = `/api/mailboxes/hello/conversations/${c.id}/status`;
    expect(await call("POST", status, { expectedVersion: "1", status: "resolved" })).toEqual({ status: 422, message: "expectedVersion is required" });
    expect(await call("POST", status, { expectedVersion: c.version, status: "closed" })).toEqual({ status: 422, message: "Unknown status" });
    expect(await call("POST", "/api/signatures", { name: 5, html: "<p>x</p>" })).toEqual({ status: 422, message: "Give the signature a name." });
    expect(await call("POST", "/api/signatures", { name: "  ", html: "<p>x</p>" })).toEqual({ status: 422, message: "Give the signature a name." });
    expect(await call("POST", "/api/signatures", { name: "A", html: "<p>x</p>", isDefault: "yes" })).toEqual({ status: 422, message: "isDefault must be true or false." });
    expect(await call("POST", "/api/signatures", { name: "A", html: "<p></p>" })).toEqual({ status: 422, message: "The signature is empty." });
    expect(await call("POST", "/api/templates", { name: "T", html: "<p>x</p>", subject: 5 })).toEqual({ status: 422, message: "The subject must be text." });
    expect((await call("POST", "/api/templates", { name: "T", html: "<p>x</p>" })).status).toBe(200);
    expect(await call("PUT", "/api/templates/0mabcdefg0123456789ab", { name: "T", html: "<p>x</p>" })).toEqual({ status: 422, message: "expectedVersion is required." });
    expect(await call("DELETE", "/api/templates/0mabcdefg0123456789ab", undefined, { expectedVersion: "abc" })).toEqual({ status: 422, message: "expectedVersion is required." });
    expect(await call("GET", "/api/conversations", undefined, { view: "bogus" })).toEqual({ status: 422, message: "Unknown view." });
    expect(await call("GET", "/api/conversations", undefined, { limit: "ten" })).toEqual({ status: 422, message: "limit must be an integer." });
    expect(await call("GET", "/api/conversations", undefined, { limit: "5", view: "needs_response" })).toMatchObject({ status: 200 });
    expect(await call("POST", "/api/signatures", undefined)).toEqual({ status: 422, message: "A JSON body is required." });
  });
});

describe("signatures", () => {
  it("keeps signatures per member with a single default", async () => {
    const h = await makeHarness();
    const first = await h.service.createSignature(alice, { name: "Short", html: "<p>Alice</p>" });
    expect(first.isDefault).toBe(true); // the first one becomes the default
    const second = await h.service.createSignature(alice, { name: "Full", html: '<p>Alice Ng<br><a href="https://sitblueprint.com">Blueprint</a></p><script>x</script>', isDefault: true });
    expect(second.html).not.toContain("script");
    let mine = await h.service.listSignatures(alice);
    expect(mine.map((s) => [s.name, s.isDefault])).toEqual([["Full", true], ["Short", false]]);

    await h.service.updateSignature(alice, first.id, { name: "Short", html: "<p>A.</p>", isDefault: true });
    mine = await h.service.listSignatures(alice);
    expect(mine.map((s) => [s.name, s.isDefault, s.html])).toEqual([["Full", false, second.html], ["Short", true, "<p>A.</p>"]]);

    // Other members neither see nor change them.
    expect(await h.service.listSignatures(bob)).toEqual([]);
    await expectError(h.service.updateSignature(bob, first.id, { name: "Mine now", html: "<p>Bob</p>" }), "not_found");
    await expectError(h.service.deleteSignature(bob, first.id), "not_found");

    await h.service.deleteSignature(alice, first.id);
    expect((await h.service.listSignatures(alice)).map((s) => s.name)).toEqual(["Full"]);
    await expectError(h.service.createSignature(alice, { name: "Blank", html: "<p></p>" }), "invalid");
  });
});

describe("templates", () => {
  it("are shared, record who changed them and refuse stale edits", async () => {
    const h = await makeHarness();
    const t = await h.service.createTemplate(alice, { name: "Intake", subject: "Next steps\r\nBcc: x@example.org", html: "<p>Hello <em>there</em></p><img src=x onerror=alert(1)>" });
    expect(t).toMatchObject({ version: 1, createdBy: { name: "Alice Ng" }, updatedBy: { name: "Alice Ng" }, subject: "Next steps Bcc: x@example.org", html: "<p>Hello <em>there</em></p>" });
    const own = async () => (await h.service.listTemplates()).filter((x) => !x.starter);
    expect((await own()).map((x) => x.name)).toEqual(["Intake"]);

    const edited = await h.service.updateTemplate(bob, t.id, { name: "Intake", html: "<p>Hi</p>", expectedVersion: 1 });
    expect(edited).toMatchObject({ version: 2, createdBy: { name: "Alice Ng" }, updatedBy: { name: "Bob Ruiz" } });
    expect(edited.subject).toBeUndefined(); // cleared when omitted

    const stale = await expectError(h.service.updateTemplate(alice, t.id, { name: "Intake", html: "<p>Mine</p>", expectedVersion: 1 }), "conflict");
    expect(stale.message).toMatch(/Bob Ruiz changed this template/);
    expect(stale.current).toMatchObject({ version: 2, html: "<p>Hi</p>" });
    await expectError(h.service.deleteTemplate(t.id, 1), "conflict");
    await h.service.deleteTemplate(t.id, 2);
    expect(await own()).toEqual([]);
    await expectError(h.service.deleteTemplate(t.id, 2), "not_found");
  });

  it("lets exactly one of two concurrent edits win", async () => {
    const h = await makeHarness();
    const t = await h.service.createTemplate(alice, { name: "Race", html: "<p>v1</p>" });
    const results = await Promise.allSettled([
      h.service.updateTemplate(alice, t.id, { name: "Race", html: "<p>alice</p>", expectedVersion: 1 }),
      h.service.updateTemplate(bob, t.id, { name: "Race", html: "<p>bob</p>", expectedVersion: 1 }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason as AppError).code).toBe("conflict");
    expect((await h.service.listTemplates()).find((x) => x.id === t.id)!.version).toBe(2);
  });
});

describe("starter templates", () => {
  /** Another api instance on the same table, as a second Lambda container would be. */
  const sibling = (h: Harness) => new MailService({ config: h.config, store: h.store, blobs: h.blobs, transport: h.transport });
  const starters = async (svc: MailService) => (await svc.listTemplates()).filter((t) => t.starter);
  const names = (list: readonly { name: string }[]) => list.map((t) => t.name).sort();
  const expected = names(STARTER_TEMPLATES);

  it("the first list adds each one once, as the template API would store it, from Blueprint Mail", async () => {
    const h = await makeHarness();
    const added = await starters(h.service);
    expect(names(added)).toEqual(expected);
    for (const source of STARTER_TEMPLATES) {
      const t = added.find((x) => x.name === source.name)!;
      expect(t).toMatchObject({ version: 1, starter: true, createdBy: { sub: "system", name: "Blueprint Mail" }, updatedBy: { sub: "system", name: "Blueprint Mail" } });
      expect(t.subject).toBe(source.subject);
      // Same HTML the API stores for a member's template with this text.
      const html = source.paragraphs.map((p) => `<p>${p.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>`).join("");
      expect(t.html).toBe((await h.service.createTemplate(alice, { name: "Copy", html })).html);
      for (const p of source.paragraphs) expect(t.html).toContain(p.replace(/&/g, "&amp;"));
    }
    expect(names(await starters(h.service))).toEqual(expected);
    expect(names(await starters(sibling(h)))).toEqual(expected);
  });

  it("are added once however many first requests arrive together", async () => {
    const h = await makeHarness();
    const lists = await Promise.all(Array.from({ length: 6 }, () => sibling(h).listTemplates()));
    for (const list of lists) expect(names(list.filter((t) => t.starter))).toEqual(expected);
    expect(names(await starters(sibling(h)))).toEqual(expected);
  });

  it("a deleted starter template stays deleted, and editing one makes it an ordinary template", async () => {
    const h = await makeHarness();
    const [first, second] = await starters(h.service);
    await h.service.deleteTemplate(first!.id, first!.version);
    const edited = await h.service.updateTemplate(bob, second!.id, { name: second!.name, html: "<p>Our own words</p>", expectedVersion: second!.version });
    expect(edited.starter).toBeUndefined();
    expect(edited).toMatchObject({ version: 2, updatedBy: { name: "Bob Ruiz" }, createdBy: { sub: "system" } });
    for (const svc of [h.service, sibling(h)]) {
      const all = await svc.listTemplates();
      expect(all.find((t) => t.id === first!.id)).toBeUndefined();
      expect(all.find((t) => t.id === second!.id)).toEqual(edited);
      expect(all.filter((t) => t.starter)).toHaveLength(STARTER_TEMPLATES.length - 2);
    }
  });

  it("a failure while adding them still serves the list, and the next list adds them", async () => {
    const h = await makeHarness();
    const transact = h.store.transact.bind(h.store);
    const spy = vi.spyOn(h.store, "transact").mockRejectedValueOnce(Object.assign(new Error("Throttled"), { name: "ThrottlingException" }));
    expect(await h.service.listTemplates()).toEqual([]);
    spy.mockImplementation(transact);
    expect(names(await starters(h.service))).toEqual(expected);
  });
});

describe("profiles, photos and the team list", () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);
  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 2)]);
  const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0xc8, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(200, 3)]);
  const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>');
  const MAX = 1024 * 1024;

  /** Every field these tests read from a response; each test asserts the status and shape it expects. */
  type AnyBody = Me & Profile & PhotoUploadTicket & { error?: { message: string } };

  /** The value, failing the test when it is missing. */
  function defined<T>(value: T | undefined): T {
    if (value === undefined) throw new Error("expected a value");
    return value;
  }

  /** The router with a caller, as the api function calls it. */
  function client(h: Harness, actor: Parameters<typeof handleApi>[1] | "anonymous" = rosa) {
    const caller = actor === "anonymous" ? undefined : actor;
    return async (method: string, path: string, body?: unknown) => {
      const res = await handleApi({ method, path, query: {}, body: body === undefined ? undefined : JSON.stringify(body) }, caller, h.service);
      const resBody = res.body as AnyBody;
      return { status: res.status, body: resBody, message: resBody.error?.message };
    };
  }
  const refOf = (fields: Record<string, string>) => ({ bucket: "app-bucket", key: fields.key! });

  it("creates the profile from the sign-in token on first use and follows name changes", async () => {
    const h = await makeHarness();
    const call = client(h);
    const me = await call("GET", "/api/me");
    expect(me.body.profile).toEqual({ sub: "sub-rosa", name: "Rosa Diaz" });
    expect((await call("GET", "/api/team")).body).toEqual([{ sub: "sub-rosa", name: "Rosa Diaz" }]);
    await client(h, alice)("GET", "/api/me");
    // A new name in the token replaces the stored one; control and bidi characters are removed.
    expect((await client(h, { ...rosa, name: "Rosa\u202e Diaz-Ortiz\n" })("GET", "/api/me")).body.profile.name).toBe("Rosa Diaz-Ortiz");
    expect((await call("GET", "/api/team")).body).toEqual([
      { sub: "sub-alice", name: "Alice Ng" },
      { sub: "sub-rosa", name: "Rosa Diaz-Ortiz" },
    ]);
  });

  it("keeps a booking link for the member's own templates, not for the team", async () => {
    const h = await makeHarness();
    const call = client(h);
    const LINK = "The booking link must be a full https:// address of up to 300 characters.";
    const link = "https://cal.example.org/rosa/30min";
    expect(await call("PUT", "/api/me/profile", { bookingLink: `  ${link}\t` })).toMatchObject({ status: 200, body: { sub: "sub-rosa", bookingLink: link } });
    expect((await call("GET", "/api/me")).body.profile.bookingLink).toBe(link);
    // Other changes keep it; the team list never shows it.
    expect((await call("PUT", "/api/me/profile", { role: "VP of Outreach" })).body).toMatchObject({ role: "VP of Outreach", bookingLink: link });
    expect((await call("GET", "/api/team")).body).toEqual([{ sub: "sub-rosa", name: "Rosa Diaz", role: "VP of Outreach" }]);
    for (const bad of ["http://cal.example.org/rosa", "javascript:alert(1)", `https://example.org/${"a".repeat(281)}`, "https://rosa:secret@cal.example.org/"]) {
      expect([bad, await call("PUT", "/api/me/profile", { bookingLink: bad })]).toEqual([bad, expect.objectContaining({ status: 422, message: LINK })]);
    }
    // A refused link changes nothing.
    expect((await call("GET", "/api/me")).body.profile.bookingLink).toBe(link);
    const cleared = await call("PUT", "/api/me/profile", { bookingLink: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({ sub: "sub-rosa", name: "Rosa Diaz", role: "VP of Outreach" });
    expect((await call("GET", "/api/me")).body.profile).toEqual({ sub: "sub-rosa", name: "Rosa Diaz", role: "VP of Outreach" });
  });

  it("saves the role as plain text, marks onboarding once, and refuses anything else", async () => {
    const h = await makeHarness();
    const call = client(h);
    const saved = await call("PUT", "/api/me/profile", { role: "  VP of\tOutreach\n", onboarded: true });
    expect(saved).toMatchObject({ status: 200, body: { sub: "sub-rosa", name: "Rosa Diaz", role: "VP of Outreach" } });
    const onboardedAt = saved.body.onboardedAt as string;
    expect(Date.parse(onboardedAt)).not.toBeNaN();
    // Onboarding stays at its first time; markup is kept as text for the app to render as text.
    expect((await call("PUT", "/api/me/profile", { role: "<b>Lead</b> & \u202eco\u2066-chair\u0000", onboarded: true })).body).toMatchObject({ role: "<b>Lead</b> & co-chair", onboardedAt });
    expect((await call("PUT", "/api/me/profile", { role: "🎨".repeat(60) })).body.role).toBe("🎨".repeat(60));
    expect((await call("PUT", "/api/me/profile", { onboarded: true })).body.role).toBe("🎨".repeat(60));
    const removed = await call("PUT", "/api/me/profile", { role: null });
    expect(removed.body).toEqual({ sub: "sub-rosa", name: "Rosa Diaz", onboardedAt });
    // Skipping the card: onboarded without a role.
    expect((await client(h, alice)("PUT", "/api/me/profile", { onboarded: true })).body).toMatchObject({ name: "Alice Ng", onboardedAt: expect.any(String) });

    const ROLE = 'The role must be 1 to 60 characters, such as "VP of Outreach".';
    const cases: [unknown, string][] = [
      [{ role: "R".repeat(61) }, ROLE],
      [{ role: "🎨".repeat(61) }, ROLE],
      [{ role: "" }, ROLE],
      [{ role: " \t\n\u0000\u202e " }, ROLE],
      [{ role: 5 }, ROLE],
      [{ onboarded: false }, "onboarded can only be true."],
      [{ onboarded: "yes" }, "onboarded can only be true."],
      [{}, "Send role, onboarded, bookingLink or more than one of them."],
      [{ name: "Someone Else" }, "Only role, onboarded and bookingLink can be changed (not name)."],
      [{ role: "VP", photoKey: "photos/sub-alice/x" }, "Only role, onboarded and bookingLink can be changed (not photoKey)."],
      [[], "The body must be a JSON object."],
    ];
    for (const [body, message] of cases) expect([JSON.stringify(body), await call("PUT", "/api/me/profile", body)]).toEqual([JSON.stringify(body), expect.objectContaining({ status: 422, message })]);
    expect((await call("GET", "/api/me")).body.profile).toEqual({ sub: "sub-rosa", name: "Rosa Diaz", onboardedAt });
  });

  it("accepts a PNG uploaded through the form, shows it to the team, and replaces it with the next one", async () => {
    const h = await makeHarness();
    const call = client(h);
    const ticket = await call("POST", "/api/me/photo/upload", { contentType: "image/png", size: PNG.length });
    expect(ticket.status).toBe(200);
    expect(ticket.body).toMatchObject({ uploadId: expect.stringMatching(/^[0-9a-f]{32}$/), maxBytes: MAX, url: "http://127.0.0.1:9/local-dev/upload" });
    expect(ticket.body.fields.key).toBe(`photos/sub-rosa/${ticket.body.uploadId}`);
    expect(ticket.body.fields["Content-Type"]).toBe("image/png");
    expect(Date.parse(ticket.body.expiresAt) - h.clock.now.getTime()).toBeLessThanOrEqual(300_000);
    expect(await h.blobs.acceptUpload(ticket.body.fields, PNG)).toEqual({ ok: true });

    const confirmed = await call("POST", "/api/me/photo/confirm", { uploadId: ticket.body.uploadId });
    expect(confirmed.status).toBe(200);
    const link = defined(h.blobs.verifyInline(new URL(defined(confirmed.body.photoUrl)).searchParams));
    // The photo is a server-made copy under its own key; the uploaded object is gone.
    expect(link).toEqual({ ref: { bucket: "app-bucket", key: expect.stringMatching(/^photos\/sub-rosa\/[0-9a-f]{32}$/) }, contentType: "image/png" });
    expect(link.ref.key).not.toBe(ticket.body.fields.key);
    expect(await h.blobs.get(link.ref)).toEqual(PNG);
    expect(await h.blobs.head(refOf(ticket.body.fields))).toBeUndefined();
    expect((await call("GET", "/api/team")).body).toEqual([{ sub: "sub-rosa", name: "Rosa Diaz", photoUrl: expect.any(String) }]);
    // Repeating the confirm (a double click) is harmless.
    expect((await call("POST", "/api/me/photo/confirm", { uploadId: ticket.body.uploadId })).status).toBe(200);

    const next = await call("POST", "/api/me/photo/upload", { contentType: "image/webp", size: WEBP.length });
    expect(await h.blobs.acceptUpload(next.body.fields, WEBP)).toEqual({ ok: true });
    const replaced = await call("POST", "/api/me/photo/confirm", { uploadId: next.body.uploadId });
    expect(h.blobs.verifyInline(new URL(defined(replaced.body.photoUrl)).searchParams)?.contentType).toBe("image/webp");
    expect(await h.blobs.head(link.ref)).toBeUndefined(); // the old photo is gone
    const jpeg = await call("POST", "/api/me/photo/upload", { contentType: "image/jpeg", size: JPEG.length });
    await h.blobs.acceptUpload(jpeg.body.fields, JPEG);
    expect((await call("POST", "/api/me/photo/confirm", { uploadId: jpeg.body.uploadId })).status).toBe(200);
  });

  it("refuses and deletes a file whose bytes are not the declared image type: WebP labelled PNG, SVG, HTML", async () => {
    const h = await makeHarness();
    const call = client(h);
    const warn = vi.spyOn(logger, "warn");
    for (const bytes of [WEBP, SVG, Buffer.from("<!doctype html><script>alert(1)</script>"), PNG.subarray(0, 4)]) {
      const ticket = await call("POST", "/api/me/photo/upload", { contentType: "image/png", size: bytes.length });
      // Labelled image/png, as the form requires; only the content is wrong.
      expect(await h.blobs.acceptUpload(ticket.body.fields, bytes)).toEqual({ ok: true });
      const res = await call("POST", "/api/me/photo/confirm", { uploadId: ticket.body.uploadId });
      expect(res).toMatchObject({ status: 422, message: "That file isn't a PNG, JPEG or WebP image. Choose another photo." });
      expect(await h.blobs.head(refOf(ticket.body.fields))).toBeUndefined();
      // The refused upload cannot be confirmed later.
      expect((await call("POST", "/api/me/photo/confirm", { uploadId: ticket.body.uploadId })).status).toBe(404);
    }
    expect((await call("GET", "/api/me")).body.profile.photoUrl).toBeUndefined();
    // Metadata only: no key, URL or upload id in the log.
    const logged = JSON.stringify(warn.mock.calls.filter(([m]) => m === "photo upload refused"));
    expect(warn.mock.calls.filter(([m]) => m === "photo upload refused")[0]![1]).toEqual({ reason: "content", declaredType: "image/png", sniffedType: "image/webp", size: WEBP.length });
    expect(logged).not.toMatch(/photos\/|sub-rosa|http/);
    warn.mockRestore();
    // SVG is not an accepted type at all.
    expect(await call("POST", "/api/me/photo/upload", { contentType: "image/svg+xml", size: SVG.length })).toMatchObject({ status: 422, message: "Photos must be PNG, JPEG or WebP." });
    expect(await call("POST", "/api/me/photo/upload", { contentType: "image/gif", size: 10 })).toMatchObject({ status: 422, message: "Photos must be PNG, JPEG or WebP." });
  });

  it("refuses a file over 1 MB at every step, and deletes one that got stored anyway", async () => {
    const h = await makeHarness();
    const call = client(h);
    expect(await call("POST", "/api/me/photo/upload", { contentType: "image/png", size: MAX + 1 })).toMatchObject({ status: 422, message: "Photos can be up to 1 MB." });
    expect(await call("POST", "/api/me/photo/upload", { contentType: "image/png", size: 0 })).toMatchObject({ status: 422, message: "The photo is empty." });
    const ticket = await call("POST", "/api/me/photo/upload", { contentType: "image/png", size: MAX });
    const big = Buffer.concat([PNG, Buffer.alloc(MAX + 1 - PNG.length)]);
    // The form refuses it, as S3 does with content-length-range...
    expect(await h.blobs.acceptUpload(ticket.body.fields, big)).toEqual({ ok: false, reason: "size outside content-length-range" });
    // ...and if it were stored anyway, confirming deletes it.
    await h.blobs.put(refOf(ticket.body.fields), big, "image/png");
    expect(await call("POST", "/api/me/photo/confirm", { uploadId: ticket.body.uploadId })).toMatchObject({ status: 422, message: "Photos can be up to 1 MB." });
    expect(await h.blobs.head(refOf(ticket.body.fields))).toBeUndefined();
    // Exactly 1 MB is fine.
    const ok = await call("POST", "/api/me/photo/upload", { contentType: "image/png", size: MAX });
    expect(await h.blobs.acceptUpload(ok.body.fields, big.subarray(0, MAX))).toEqual({ ok: true });
    expect((await call("POST", "/api/me/photo/confirm", { uploadId: ok.body.uploadId })).status).toBe(200);
  });

  it("refuses a stored object whose Content-Type is not the one the form was issued for", async () => {
    const h = await makeHarness();
    const call = client(h);
    const ticket = await call("POST", "/api/me/photo/upload", { contentType: "image/png", size: PNG.length });
    await h.blobs.put(refOf(ticket.body.fields), PNG, "text/html");
    expect((await call("POST", "/api/me/photo/confirm", { uploadId: ticket.body.uploadId })).status).toBe(422);
    expect(await h.blobs.head(refOf(ticket.body.fields))).toBeUndefined();
  });

  it("never lets one member confirm, overwrite or delete another member's photo", async () => {
    const h = await makeHarness();
    const asRosa = client(h);
    const asBob = client(h, bob);
    const ticket = await asRosa("POST", "/api/me/photo/upload", { contentType: "image/png", size: PNG.length });
    await h.blobs.acceptUpload(ticket.body.fields, PNG);
    const rosaRef = refOf(ticket.body.fields);

    // Bob names Rosa's upload: refused, and her object is untouched.
    expect(await asBob("POST", "/api/me/photo/confirm", { uploadId: ticket.body.uploadId })).toMatchObject({ status: 404 });
    expect(await h.blobs.head(rosaRef)).toEqual({ size: PNG.length, contentType: "image/png" });
    // Keys are never accepted from the client.
    for (const body of [{ uploadId: ticket.body.uploadId, key: rosaRef.key }, { key: rosaRef.key }, { uploadId: "../sub-rosa/" + ticket.body.uploadId }, { uploadId: ticket.body.uploadId.toUpperCase() }]) {
      expect((await asBob("POST", "/api/me/photo/confirm", body)).status).toBe(422);
    }
    // Bob's own form cannot be pointed at Rosa's key, nor gain fields.
    const bobTicket = await asBob("POST", "/api/me/photo/upload", { contentType: "image/png", size: PNG.length });
    expect(bobTicket.body.fields.key).toBe(`photos/sub-bob/${bobTicket.body.uploadId}`);
    expect(await h.blobs.acceptUpload({ ...bobTicket.body.fields, key: rosaRef.key }, PNG)).toEqual({ ok: false, reason: "key does not match the policy" });
    expect(await h.blobs.acceptUpload({ ...bobTicket.body.fields, "Content-Type": "image/svg+xml" }, SVG)).toEqual({ ok: false, reason: "Content-Type does not match the policy" });
    expect(await h.blobs.acceptUpload({ ...bobTicket.body.fields, acl: "public-read" }, PNG)).toEqual({ ok: false, reason: "unexpected form field" });
    expect(await h.blobs.acceptUpload({ ...ticket.body.fields, policy: defined(bobTicket.body.fields.policy) }, PNG)).toEqual({ ok: false, reason: "bad signature" });
    expect(await h.blobs.acceptUpload({ ...bobTicket.body.fields, key: rosaRef.key, signature: defined(ticket.body.fields.signature) }, PNG)).toEqual({ ok: false, reason: "bad signature" });
    // Bob removing "his" photo touches nothing of Rosa's.
    expect((await asBob("DELETE", "/api/me/photo")).status).toBe(200);
    const confirmed = await asRosa("POST", "/api/me/photo/confirm", { uploadId: ticket.body.uploadId });
    expect(confirmed.status).toBe(200);
    expect(await h.blobs.get(defined(h.blobs.verifyInline(new URL(defined(confirmed.body.photoUrl)).searchParams)).ref)).toEqual(PNG);
  });

  it("only the newest upload can be confirmed; an abandoned one is deleted when the next is requested", async () => {
    const h = await makeHarness();
    const call = client(h);
    const first = await call("POST", "/api/me/photo/upload", { contentType: "image/png", size: PNG.length });
    await h.blobs.acceptUpload(first.body.fields, PNG);
    const second = await call("POST", "/api/me/photo/upload", { contentType: "image/png", size: PNG.length });
    expect(await h.blobs.head(refOf(first.body.fields))).toBeUndefined();
    expect((await call("POST", "/api/me/photo/confirm", { uploadId: first.body.uploadId })).status).toBe(404);
    expect(await call("POST", "/api/me/photo/confirm", { uploadId: second.body.uploadId })).toMatchObject({ status: 404, message: "The photo hasn't finished uploading. Try again." });
    // The older form still works at storage until it expires; what it uploads can never be confirmed.
    expect(await h.blobs.acceptUpload(first.body.fields, PNG)).toEqual({ ok: true });
    expect(await call("POST", "/api/me/photo/confirm", { uploadId: first.body.uploadId })).toMatchObject({ status: 404, message: "This upload expired or was replaced. Choose the photo again." });
    expect((await call("GET", "/api/me")).body.profile.photoUrl).toBeUndefined();
  });

  it("removes the photo and its object; removing again is harmless", async () => {
    const h = await makeHarness();
    const call = client(h);
    const ticket = await call("POST", "/api/me/photo/upload", { contentType: "image/jpeg", size: JPEG.length });
    await h.blobs.acceptUpload(ticket.body.fields, JPEG);
    await call("POST", "/api/me/photo/confirm", { uploadId: ticket.body.uploadId });
    expect(await call("DELETE", "/api/me/photo")).toMatchObject({ status: 200, body: { sub: "sub-rosa", name: "Rosa Diaz" } });
    expect(await h.blobs.head(refOf(ticket.body.fields))).toBeUndefined();
    expect((await call("DELETE", "/api/me/photo")).body.photoUrl).toBeUndefined();
    expect((await call("GET", "/api/team")).body).toEqual([{ sub: "sub-rosa", name: "Rosa Diaz" }]);
  });

  it("is reachable only by signed-in members of the access group", async () => {
    const h = await makeHarness();
    const routes: [string, string, unknown?][] = [
      ["GET", "/api/me"],
      ["PUT", "/api/me/profile", { role: "VP" }],
      ["POST", "/api/me/photo/upload", { contentType: "image/png", size: 10 }],
      ["POST", "/api/me/photo/confirm", { uploadId: "0".repeat(32) }],
      ["DELETE", "/api/me/photo"],
      ["GET", "/api/team"],
    ];
    for (const [method, path, body] of routes) {
      expect((await client(h, "anonymous")(method, path, body)).status).toBe(401);
      expect((await client(h, new AppError("forbidden", "Your account doesn't have access to Blueprint Mail."))(method, path, body)).status).toBe(403);
    }
    expect(await h.store.listProfiles()).toEqual([]);
  });

  it("outbound messages carry the sender's sub, which matches their team entry", async () => {
    const h = await makeHarness();
    await h.deliver(await mail({ from: "x@example.org", to: "hello@sitblueprint.com", subject: "Avatars" }), ["hello@sitblueprint.com"]);
    const [c] = (await h.service.listConversations({})).conversations;
    await h.service.me(rosa);
    await h.service.reply(rosa, "hello", c!.id, { requestKey: key(), to: [{ address: "x@example.org" }], cc: [], html: "<p>Hi</p>" });
    const sent = (await h.service.getConversation("hello", c!.id)).messages.find((m) => m.direction === "outbound")!;
    expect(sent.sentBy).toEqual({ sub: "sub-rosa", name: "Rosa Diaz" });
    expect((await h.service.team()).map((m) => m.sub)).toContain(sent.sentBy!.sub);
  });
});
