/**
 * The shapes of mail the club's shared inbox receives (src/local/shapes.ts), delivered through
 * ingestion and read back through the service, as the web app reads them. Runs once per store.
 */
import { afterAll, describe, expect, it } from "vitest";
import type { ConversationSummary, MessageView } from "../src/api-types.js";
import { sesRfcMessageId } from "../src/transport.js";
import * as S from "../src/local/shapes.js";
import { alice, key, mail, makeHarness, MAILBOXES, stopDynamo, type Harness, type MailSpec } from "./harness.js";

afterAll(() => stopDynamo());

const HELLO = S.HELLO;

async function deliverOne(h: Harness, spec: MailSpec): Promise<{ conversation: ConversationSummary; message: MessageView }> {
  const res = await h.deliver(await mail(spec), [HELLO]);
  expect(res.stored).toEqual(["hello"]);
  const list = await h.service.listConversations({ mailboxId: "hello", limit: 100 });
  const conversation = list.conversations.find((c) => c.subject === (spec.subject || "(no subject)"));
  expect(conversation, spec.subject).toBeDefined();
  const detail = await h.service.getConversation("hello", conversation!.id);
  return { conversation: conversation!, message: detail.messages.at(-1)! };
}

describe("a short reply above a long quoted exchange", () => {
  it("Gmail HTML: the excerpt is the new text, and every level of history is marked to fold", async () => {
    const h = await makeHarness();
    const { conversation, message } = await deliverOne(h, S.gmailReply());
    expect(conversation.snippet).toBe(S.REPLY_EXCERPT);
    // Outermost quote holds both earlier messages; the web app folds the outermost marker.
    expect(message.html).toMatch(/^<div dir="ltr"><div>Thursday at 4 works/);
    expect(message.html!.match(/data-quoted="true"/g)).toHaveLength(4);
    expect(message.html).toContain("Riverbend Tutoring Collective, a small after-school program");
  });

  it("Outlook HTML: the excerpt is the new text, and the From/Sent divider starts the folded history", async () => {
    const h = await makeHarness();
    const { conversation, message } = await deliverOne(h, S.outlookReply());
    expect(conversation.snippet).toBe(S.OUTLOOK_EXCERPT);
    // The divider block is marked; everything after it in the message is the earlier email.
    expect(message.html).toMatch(/<div dir="ltr" data-quoted="rest"><font [^>]*><b>From:<\/b>/);
    const [before, after] = message.html!.split('data-quoted="rest"');
    expect(before).toContain("Could we move the call to 10:30?");
    expect(before).not.toContain("Thanks for walking us through");
    expect(after).toContain("Thanks for walking us through");
    // Our marker only: a sender can't fold part of its own message.
    const spoof = await deliverOne(h, { ...S.outlookReply({ tag: "spoof" }), html: '<p>Visible</p><div data-quoted="rest">also visible</div>' });
    expect(spoof.message.html).toBe("<p>Visible</p><div>also visible</div>");
  });

  it("plain text: the excerpt stops before the “On …, … wrote:” line and the > lines", async () => {
    const h = await makeHarness();
    const { conversation, message } = await deliverOne(h, S.plainReply());
    expect(conversation.snippet).toBe(S.PLAIN_EXCERPT);
    expect(message.html).toBeUndefined();
    expect(message.text).toContain("> Our project-team applications closed in September");
  });

  it("each reply is its own message in one thread when it answers our message", async () => {
    const h = await makeHarness();
    const first = await deliverOne(h, { from: "Tomás Rivera <tomas@riverbend.example.org>", to: HELLO, subject: "Spring tutoring sign-up site", text: "Hello Blueprint team.", messageId: "<first-1@riverbend.example.org>" });
    await h.service.reply(alice, "hello", first.conversation.id, { requestKey: key(), to: [{ address: "tomas@riverbend.example.org" }], cc: [], html: "Thanks, Tomás." });
    const ours = sesRfcMessageId(h.transport.providerIds[0]!, "us-east-1");
    await h.deliver(await mail({ ...S.gmailReply(), inReplyTo: ours, references: `<first-1@riverbend.example.org> ${ours}` }), [HELLO]);
    const list = (await h.service.listConversations({ mailboxId: "hello" })).conversations;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ messageCount: 3, snippet: S.REPLY_EXCERPT, status: "needs_response" });
  });

  it("each message carries its own preview, made the way the list's excerpt is: no quotes or attributions", async () => {
    const h = await makeHarness();
    const first = await deliverOne(h, { from: "Tomás Rivera <tomas@riverbend.example.org>", to: HELLO, subject: "Spring tutoring sign-up site", text: "Hello Blueprint team.", messageId: "<first-2@riverbend.example.org>" });
    await h.service.reply(alice, "hello", first.conversation.id, { requestKey: key(), to: [{ address: "tomas@riverbend.example.org" }], cc: [], html: "Thanks, Tomás.", quotePrevious: true });
    const ours = sesRfcMessageId(h.transport.providerIds[0]!, "us-east-1");
    await h.deliver(await mail({ ...S.gmailReply(), inReplyTo: ours, references: `<first-2@riverbend.example.org> ${ours}` }), [HELLO]);
    await h.deliver(await mail({ ...S.plainReply(), inReplyTo: ours, references: ours }), [HELLO]);
    const detail = await h.service.getConversation("hello", first.conversation.id);
    expect(detail.messages.map((m) => m.snippet)).toEqual(["Hello Blueprint team.", "Thanks, Tomás.", S.REPLY_EXCERPT, S.PLAIN_EXCERPT]);
    // The quoted history is still in the bodies; only the preview leaves it out.
    expect(detail.messages[1]!.text).toContain("> Hello Blueprint team.");
    expect(detail.snippet).toBe(detail.messages.at(-1)!.snippet);
  });
});

describe("forwards", () => {
  it("a forward keeps the forwarded message in the body, and the excerpt is the sender’s note", async () => {
    const h = await makeHarness();
    const { conversation, message } = await deliverOne(h, S.forward());
    expect(conversation.snippet).toBe("Sharing in case the nonprofit team wants to apply.");
    expect(message.html).toContain("---------- Forwarded message ---------");
    expect(message.html).toContain(S.FORWARDED_LINE);
  });

  it("a nested forward with no note keeps both forwarded headers and the content, and its excerpt is the forward itself", async () => {
    const h = await makeHarness();
    const { conversation, message } = await deliverOne(h, S.nestedForward());
    expect(message.html!.match(/---------- Forwarded message ---------/g)).toHaveLength(2);
    expect(message.html).toContain(S.NESTED_FORWARD_LINE);
    // Nothing new above the forward, so the excerpt is the forward rather than an empty line.
    expect(conversation.snippet).toMatch(/^---------- Forwarded message --------- From: Outreach Team/);
  });
});

describe("calendar invitations", () => {
  it("an invitation quoted under new text: the excerpt is the note, and the invitation is folded history", async () => {
    const h = await makeHarness();
    const { conversation, message } = await deliverOne(h, S.quotedInvite());
    expect(conversation.snippet).toBe(
      "Adding Priya from our nonprofit team, since she’s leading the spring partner projects. I can’t make the 14th, but she can take it from here. Ravi",
    );
    expect(message.html).toMatch(/<div data-quoted="true">.*Semester planning with Lumen Robotics Club/s);
  });

  it("a platform invitation keeps its text/calendar part as an .ics download next to the readable body", async () => {
    const h = await makeHarness();
    const { conversation, message } = await deliverOne(h, S.platformInvite());
    expect(conversation.snippet).toMatch(/^Partner check-in with Civic Tech Fund Tuesday Jan 12, 2027/);
    expect(message.html).toContain("Organizer: Harper Quinn");
    // The text/calendar part and the identical invite.ics attachment are one file: only invite.ics is
    // listed, under its own index, and it downloads the event.
    expect(message.attachments.map((a) => [a.index, a.filename, a.contentType])).toEqual([[1, "invite.ics", "application/ics"]]);
    const link = await h.service.attachmentLink("hello", conversation.id, message.id, 1);
    const q = new URL(link.url).searchParams;
    expect(q.get("f")).toBe("invite.ics");
    const file = await h.blobs.get(h.blobs.verify(q)!.ref);
    expect(file!.toString("utf8")).toContain("UID:partner-checkin@calendar.example.com");
    await expect(h.service.attachmentLink("hello", conversation.id, message.id, 0)).rejects.toMatchObject({ code: "not_found" });
  });

  it("a platform invitation with a second, different .ics file keeps that file next to the invitation", async () => {
    const h = await makeHarness();
    const spec = S.platformInvite();
    const { message } = await deliverOne(h, { ...spec, attachments: [{ filename: "updated.ics", content: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n", contentType: "text/calendar" }] });
    expect(message.attachments.map((a) => [a.index, a.filename])).toEqual([
      [1, "updated.ics"],
      [2, "invite.ics"],
    ]);
  });

  it("an invitation sent as an .ics attachment keeps the file", async () => {
    const h = await makeHarness();
    const { message } = await deliverOne(h, S.icsAttachmentInvite());
    expect(message.attachments).toEqual([expect.objectContaining({ index: 0, filename: "invite.ics", contentType: "text/calendar", inline: false })]);
  });
});

describe("a long, link-heavy newsletter", () => {
  it("renders without its head, scripts, styles or remote images, keeps every link with our rel, and stays small", async () => {
    const h = await makeHarness();
    const { conversation, message } = await deliverOne(h, S.newsletter());
    const html = message.html!;
    expect(html.startsWith("<div")).toBe(true); // no stray <title> text above the content
    expect(html).not.toMatch(/<(script|style|title|head|meta)\b/i);
    expect(html).not.toContain("window.tracked");
    expect(html).not.toContain("@media");
    expect(html).not.toMatch(/<img\b/i); // both remote images are gone
    expect(message.remoteContentBlocked).toBe(true);
    const anchors = html.match(/<a [^>]*>/g) ?? [];
    expect(anchors).toHaveLength(8 + 3 + 2 + 2); // one per story, three at the top, two columns, preferences and unsubscribe
    expect(new Set(anchors.map((a) => /href="([^"]+)"/.exec(a)![1])).size).toBe(S.NEWSLETTER_LINK_COUNT - 1); // the story links reuse the first eleven
    for (const a of anchors) expect(a).toMatch(/rel="noopener noreferrer nofollow"/);
    expect(anchors.some((a) => a.includes("unsubscribe"))).toBe(true);
    expect(html.length).toBeLessThan(16_000);
    expect(conversation.snippet.startsWith(S.NEWSLETTER_PREHEADER)).toBe(true);
    expect(conversation.snippet).not.toMatch(/https?:|\[|WINTER/);
  });
});

describe("attachments", () => {
  it("keeps four attached files, in order and not inline, apart from the three links in the body", async () => {
    const h = await makeHarness();
    const { conversation, message } = await deliverOne(h, S.withAttachments());
    expect(message.attachments.map((a) => [a.index, a.filename, a.inline])).toEqual(S.ATTACHMENT_NAMES.map((n, i) => [i, n, false]));
    expect(message.attachments.map((a) => a.contentType)).toEqual(["application/pdf", "text/csv", "image/png", "text/plain"]);
    expect(message.html!.match(/<a /g)).toHaveLength(3);
    for (const a of message.attachments) expect(message.html).not.toContain(a.filename);
    const link = await h.service.attachmentLink("hello", conversation.id, message.id, 3);
    expect(link.url).toBeTruthy();
  });
});

describe("subjects", () => {
  it("keeps a very long subject whole", async () => {
    const h = await makeHarness();
    const { conversation, message } = await deliverOne(h, S.longSubject());
    expect(conversation.subject).toBe(S.LONG_SUBJECT);
    expect(message.subject).toBe(S.LONG_SUBJECT);
  });

  it("keeps Re:, Fwd: and RE: FW: prefixes as sent, each its own conversation, and a reply adds no second Re:", async () => {
    const h = await makeHarness();
    for (const spec of S.prefixedSubjects()) await h.deliver(await mail(spec), [HELLO]);
    const list = (await h.service.listConversations({ mailboxId: "hello" })).conversations;
    expect(list.map((c) => c.subject).sort()).toEqual(["Fwd: Mentor night recap", "RE: FW: Room booking for build night", "Re: Quick follow-up"]);
    const twice = list.find((c) => c.subject.startsWith("RE: FW:"))!;
    const detail = await h.service.getConversation("hello", twice.id, alice);
    expect(detail.replyDefaults.subject).toBe("RE: FW: Room booking for build night");
    const fwd = list.find((c) => c.subject.startsWith("Fwd:"))!;
    expect((await h.service.getConversation("hello", fwd.id, alice)).replyDefaults.subject).toBe("Re: Fwd: Mentor night recap");
  });

  it("keeps one emoji in a subject", async () => {
    const h = await makeHarness();
    const { conversation } = await deliverOne(h, S.emojiSubject());
    expect(conversation.subject).toBe(S.EMOJI_SUBJECT);
    expect([...conversation.subject].at(-1)).toBe("🎉");
  });

  it("an empty subject shows as “(no subject)” and the excerpt is only the body", async () => {
    const h = await makeHarness();
    const { conversation, message } = await deliverOne(h, S.emptySubject());
    expect(conversation.subject).toBe("(no subject)");
    expect(message.subject).toBe("");
    expect(conversation.snippet).toBe(S.EMPTY_SUBJECT_BODY);
  });
});

describe("non-English mail", () => {
  it("a Spanish plain-text reply: the excerpt stops before the wrapped “El …, … escribió:” line and the > lines", async () => {
    const h = await makeHarness();
    const { conversation, message } = await deliverOne(h, S.spanishReply());
    expect(conversation.snippet).toBe(S.SPANISH_REPLY_EXCERPT);
    expect(message.snippet).toBe(S.SPANISH_REPLY_EXCERPT);
    expect(message.text).toContain("> Gracias por escribirnos.");
  });

  it("keeps Spanish and Japanese subjects and bodies, and search finds them", async () => {
    const h = await makeHarness();
    const es = await deliverOne(h, S.spanish());
    expect(es.conversation.snippet).toMatch(/^Hola equipo de Blueprint: Somos la Asociación Vecinal Las Lomas/);
    const ja = await deliverOne(h, S.japanese());
    expect(ja.conversation.subject).toBe(S.JAPANESE_SUBJECT);
    expect(ja.conversation.snippet.startsWith(S.JAPANESE_BODY_START)).toBe(true);
    expect(ja.message.text).toContain("さくらが丘こども食堂");
    const found = await h.service.listConversations({ q: "ボランティア" });
    expect(found.conversations.map((c) => c.id)).toEqual([ja.conversation.id]);
    expect((await h.service.listConversations({ q: "asociación" })).conversations.map((c) => c.id)).toEqual([es.conversation.id]);
  });
});

describe("automatic mail", () => {
  /** Our email to Tomás, optionally moved to `status` by Alice, and its Message-ID. */
  async function ourConversation(h: Harness, status?: "needs_response" | "resolved") {
    const subject = "Next steps for your Blueprint project";
    const sent = await h.service.compose(alice, { mailboxId: "hello", requestKey: key(), subject, to: [{ address: "tomas@riverbend.example.org" }], cc: [], html: "Hi Tomás, here are our next steps." });
    expect(sent.conversation.status).toBe("waiting");
    if (status) await h.service.setStatus(alice, "hello", sent.conversation.id, { expectedVersion: sent.conversation.version, status });
    return { id: sent.conversation.id, subject, ours: sesRfcMessageId(h.transport.providerIds.at(-1)!, "us-east-1") };
  }
  async function only(h: Harness): Promise<ConversationSummary> {
    const list = (await h.service.listConversations({ mailboxId: "hello" })).conversations;
    expect(list).toHaveLength(1);
    return list[0]!;
  }

  it("an out-of-office reply (Auto-Submitted: auto-replied) joins our conversation, keeps Waiting and marks it unread", async () => {
    const h = await makeHarness();
    const c = await ourConversation(h);
    await h.deliver(await mail(S.outOfOffice(c.ours, c.subject)), [HELLO]);
    const after = await only(h);
    expect(after).toMatchObject({ id: c.id, messageCount: 2, status: "waiting", unread: true, lastDirection: "inbound" });
    expect(after.snippet).toMatch(/^I’m away until January 4/);
    expect((await h.service.listConversations({ view: "needs_response" })).conversations).toEqual([]);
    expect((await h.service.listConversations({ view: "unread" })).conversations.map((x) => x.id)).toEqual([c.id]);
  });

  it.each([
    ["Auto-Submitted: auto-replied", { "Auto-Submitted": "auto-replied" }],
    ["Auto-Submitted in capitals", { "Auto-Submitted": "Auto-Replied" }],
    ["X-Autoreply: yes", { "X-Autoreply": "yes" }],
    ["X-Autorespond", { "X-Autorespond": "Out of office" }],
    ["Precedence: auto_reply", { Precedence: "auto_reply" }],
  ])("an automatic reply marked %s leaves a Resolved conversation Resolved and unread", async (_label, headers) => {
    const h = await makeHarness();
    const c = await ourConversation(h, "resolved");
    await h.deliver(await mail({ ...S.outOfOffice(c.ours, c.subject), headers }), [HELLO]);
    expect(await only(h)).toMatchObject({ id: c.id, messageCount: 2, status: "resolved", unread: true });
  });

  it.each([
    ["Auto-Submitted: no", { "Auto-Submitted": "no" }],
    ["no marker, even with an “Automatic reply:” subject", {}],
    ["Auto-Submitted: auto-generated", { "Auto-Submitted": "auto-generated" }],
    ["Precedence: bulk", { Precedence: "bulk" }],
  ])("a reply marked %s is normal mail: it reopens a Resolved conversation in Needs response", async (_label, headers) => {
    const h = await makeHarness();
    const c = await ourConversation(h, "resolved");
    await h.deliver(await mail({ ...S.outOfOffice(c.ours, c.subject), headers }), [HELLO]);
    expect(await only(h)).toMatchObject({ id: c.id, messageCount: 2, status: "needs_response", unread: true });
  });

  it("an automatic reply that starts a conversation is filed like any new mail", async () => {
    const h = await makeHarness();
    await h.deliver(await mail(S.outOfOffice("<unknown-thread@example.org>", "Something we never sent")), [HELLO]);
    expect(await only(h)).toMatchObject({ status: "needs_response", unread: true, messageCount: 1 });
  });

  it("a mailbox whose mail needs no response keeps its rule for automatic replies", async () => {
    const h = await makeHarness({ mailboxes: MAILBOXES.map((m) => (m.id === "design" ? { ...m, inboundStatus: "resolved" as const } : m)) });
    const design = "design@sitblueprint.com";
    const first = S.outOfOffice("<unknown-thread@example.org>", "Sign-in code", { to: design });
    await h.deliver(await mail(first), [design]);
    const [c] = (await h.service.listConversations({ mailboxId: "design" })).conversations;
    expect(c).toMatchObject({ status: "resolved", unread: true });
    const rfc = (await h.store.getConversationWithItems("design", c!.id))!.messages[0]!.rfcMessageId;
    await h.service.getConversation("design", c!.id);
    await h.service.setStatus(alice, "design", c!.id, { expectedVersion: c!.version, status: "needs_response" });
    await h.deliver(await mail(S.outOfOffice(rfc, "Sign-in code", { to: design })), [design]);
    expect((await h.service.listConversations({ mailboxId: "design" })).conversations[0]).toMatchObject({ id: c!.id, status: "needs_response", unread: true, messageCount: 2 });
  });

  it("a form platform's notice (Auto-Submitted: auto-generated) is its own Needs response conversation", async () => {
    const h = await makeHarness();
    const { conversation } = await deliverOne(h, S.formNotification());
    expect(conversation).toMatchObject({ status: "needs_response", messageCount: 1 });
    expect(conversation.snippet).toBe("Your form Project interest form has a new response. Organization Oak Hollow Animal Rescue (fictional) Need Adoption listings that volunteers can update View all responses");
  });
});

describe("a batch of near-identical notices", () => {
  it("13 deliveries with the same subject and text but their own Message-IDs stay 13 conversations", async () => {
    const h = await makeHarness();
    for (const spec of S.noticeBatch(13)) await h.deliver(await mail(spec), [HELLO]);
    const list = (await h.service.listConversations({ mailboxId: "hello", limit: 100 })).conversations;
    expect(list).toHaveLength(13);
    expect(new Set(list.map((c) => c.id)).size).toBe(13);
    for (const c of list) expect(c).toMatchObject({ subject: S.BATCH_SUBJECT, snippet: S.BATCH_TEXT, messageCount: 1, status: "needs_response" });
  });
});
