import { afterAll, describe, expect, it } from "vitest";
import type { ConversationDetail, MessagePage } from "../src/api-types.js";
import { handleApi } from "../src/http/router.js";
import type { WriteOp } from "../src/store.js";
import { alice, key, mail, makeHarness, stopDynamo, type Harness } from "./harness.js";

afterAll(() => stopDynamo());

const HELLO = "hello@sitblueprint.com";
const PAT = { address: "pat@partner.example.org" };

async function firstConversation(h: Harness, subject: string, messageId: string) {
  await h.deliver(await mail({ from: "Pat Lee <pat@partner.example.org>", to: HELLO, subject, messageId, text: "Can we meet on Friday?" }), [HELLO]);
  const [c] = (await h.service.listConversations({})).conversations;
  return c!;
}

/** Makes every transaction that writes a conversation row fail (not a condition failure) while `failing.on` is set. */
function failConversationWrites(h: Harness): { on: boolean } {
  const failing = { on: true };
  const transact = h.store.transact.bind(h.store);
  h.store.transact = async (ops: WriteOp[]) => {
    if (failing.on && ops.some((op) => op.item.type === "conversation")) throw new Error("Simulated storage outage");
    return transact(ops);
  };
  return failing;
}

/** The size API Gateway's Lambda integration sees: the proxy result as the handler returns it, serialized. */
function lambdaResponseBytes(body: unknown): number {
  return Buffer.byteLength(JSON.stringify({ statusCode: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(body) }));
}
const LAMBDA_RESPONSE_LIMIT = 6 * 1024 * 1024;

describe("a reply that finishes after newer inbound mail", () => {
  it("records the reply but leaves the newer mail in Needs response and Unread, with its own preview", async () => {
    const h = await makeHarness();
    const c = await firstConversation(h, "Schedule", "<sched-1@partner.example.org>");
    await h.service.getConversation("hello", c.id, alice); // read
    h.transport.during = async () => {
      h.transport.during = undefined;
      // Pat writes again while SES is still taking Alice's reply.
      await h.deliver(
        await mail({ from: "Pat Lee <pat@partner.example.org>", to: HELLO, subject: "Re: Schedule", inReplyTo: "<sched-1@partner.example.org>", text: "Friday no longer works for us." }),
        [HELLO],
      );
    };
    const res = await h.service.reply(alice, "hello", c.id, { requestKey: key(), to: [PAT], cc: [], html: "Friday works." });
    expect(res.attempt.status).toBe("accepted");

    const after = (await h.store.getConversation("hello", c.id))!;
    expect(after).toMatchObject({ status: "needs_response", unread: true, lastDirection: "inbound", messageCount: 3, snippet: "Friday no longer works for us." });
    expect(after.lastOutboundAt).toBeDefined();
    expect((await h.service.listConversations({ view: "needs_response" })).conversations.map((x) => x.id)).toEqual([c.id]);
    expect((await h.service.listConversations({ view: "unread" })).conversations.map((x) => x.id)).toEqual([c.id]);
    expect((await h.service.listConversations({ view: "sent" })).conversations.map((x) => x.id)).toEqual([c.id]);
    const detail = await h.service.getConversation("hello", c.id, alice);
    expect(detail.messages.map((m) => m.direction)).toEqual(["inbound", "outbound", "inbound"]);
    expect(detail.history.filter((e) => e.action === "replied")).toHaveLength(1);
  });

  it("a reply that is still the newest message moves the conversation to waiting as before", async () => {
    const h = await makeHarness();
    const c = await firstConversation(h, "Schedule", "<sched-2@partner.example.org>");
    const res = await h.service.reply(alice, "hello", c.id, { requestKey: key(), to: [PAT], cc: [], html: "Friday works." });
    expect(res.conversation).toMatchObject({ status: "waiting", unread: false, lastDirection: "outbound", messageCount: 2, snippet: "Friday works." });
  });
});

describe("an accepted send whose conversation write failed", () => {
  it("a new compose appears in Sent once the SES event arrives after storage recovers", async () => {
    const h = await makeHarness();
    const failing = failConversationWrites(h);
    const res = await h.service.compose(alice, { mailboxId: "hello", requestKey: key(), subject: "Quarterly check-in", to: [PAT], cc: [], html: "Hello Pat" });
    expect(res.attempt.status).toBe("accepted");
    expect(await h.store.getConversation("hello", res.conversation.id)).toBeUndefined();
    failing.on = false;

    expect(await h.service.applySesEvent({ eventType: "Delivery", mail: { messageId: h.transport.providerIds[0]! } })).toBe("updated");
    expect((await h.service.sendAttempt(alice, res.attempt.requestKey)).status).toBe("delivered");
    const [sent] = (await h.service.listConversations({ view: "sent" })).conversations;
    expect(sent).toMatchObject({ id: res.conversation.id, subject: "Quarterly check-in", status: "waiting", messageCount: 1, lastDirection: "outbound", snippet: "Hello Pat" });
    const detail = await h.service.getConversation("hello", res.conversation.id, alice);
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]).toMatchObject({ sendStatus: "delivered", text: "Hello Pat" });
    expect(detail.history.map((e) => e.action)).toEqual(["composed"]);
    // A repeated event changes nothing more.
    await h.service.applySesEvent({ eventType: "Delivery", mail: { messageId: h.transport.providerIds[0]! } });
    expect((await h.store.getConversation("hello", res.conversation.id))!.messageCount).toBe(1);
  });

  it("a reply is counted and shown in Sent once the SES event arrives after storage recovers", async () => {
    const h = await makeHarness();
    const c = await firstConversation(h, "Schedule", "<sched-3@partner.example.org>");
    const failing = failConversationWrites(h);
    const res = await h.service.reply(alice, "hello", c.id, { requestKey: key(), to: [PAT], cc: [], html: "Friday works." });
    expect(res.attempt.status).toBe("accepted");
    expect(res.conversation.messageCount).toBe(1);
    failing.on = false;

    expect(await h.service.applySesEvent({ eventType: "Send", mail: { messageId: h.transport.providerIds[0]! } })).toBe("updated");
    expect(await h.store.getConversation("hello", c.id)).toMatchObject({ messageCount: 2, status: "waiting", lastDirection: "outbound", snippet: "Friday works." });
    expect((await h.service.listConversations({ view: "sent" })).conversations.map((x) => x.id)).toEqual([c.id]);
    const detail = await h.service.getConversation("hello", c.id, alice);
    expect(detail.history.filter((e) => e.action === "replied")).toHaveLength(1);
    await h.service.applySesEvent({ eventType: "Delivery", mail: { messageId: h.transport.providerIds[0]! } });
    expect((await h.store.getConversation("hello", c.id))!.messageCount).toBe(2);
  });

  it("a repair after newer inbound mail counts the reply without taking the conversation out of Needs response", async () => {
    const h = await makeHarness();
    const c = await firstConversation(h, "Schedule", "<sched-4@partner.example.org>");
    const failing = failConversationWrites(h);
    await h.service.reply(alice, "hello", c.id, { requestKey: key(), to: [PAT], cc: [], html: "Friday works." });
    failing.on = false;
    await h.deliver(
      await mail({ from: "Pat Lee <pat@partner.example.org>", to: HELLO, subject: "Re: Schedule", inReplyTo: "<sched-4@partner.example.org>", text: "Friday no longer works." }),
      [HELLO],
    );
    await h.service.applySesEvent({ eventType: "Delivery", mail: { messageId: h.transport.providerIds[0]! } });
    const after = (await h.store.getConversation("hello", c.id))!;
    expect(after).toMatchObject({ messageCount: 3, status: "needs_response", unread: true, lastDirection: "inbound", snippet: "Friday no longer works." });
    expect(after.lastOutboundAt).toBeDefined();
  });
});

describe("conversation detail size", () => {
  const detailPath = (id: string) => `/api/mailboxes/hello/conversations/${id}`;

  it("a message larger than the response limit is cut, marked, and its original stays downloadable", async () => {
    const h = await makeHarness();
    const big = "These are ordinary fixture words in one mail body.\n".repeat(140_000); // about 7 MB
    await h.deliver(await mail({ from: "pat@partner.example.org", to: HELLO, subject: "Big", messageId: "<big-1@partner.example.org>", text: big }), [HELLO]);
    const [c] = (await h.service.listConversations({})).conversations;
    const res = await handleApi({ method: "GET", path: detailPath(c!.id), query: {}, body: undefined }, alice, h.service);
    expect(res.status).toBe(200);
    expect(lambdaResponseBytes(res.body)).toBeLessThanOrEqual(LAMBDA_RESPONSE_LIMIT);
    const detail = res.body as ConversationDetail;
    const [m] = detail.messages;
    expect(m!.truncated).toBe(true);
    expect(big.startsWith(m!.text)).toBe(true);
    expect(m!.text.length).toBeGreaterThan(1000);

    // The single-message route has the same bound.
    const one = await handleApi({ method: "GET", path: `${detailPath(c!.id)}/messages/${m!.id}`, query: {}, body: undefined }, alice, h.service);
    expect(one.status).toBe(200);
    expect(lambdaResponseBytes(one.body)).toBeLessThanOrEqual(LAMBDA_RESPONSE_LIMIT);

    const link = await handleApi({ method: "GET", path: `${detailPath(c!.id)}/messages/${m!.id}/original`, query: {}, body: undefined }, alice, h.service);
    expect(link.status).toBe(200);
    const verified = h.blobs.verify(new URL((link.body as { url: string }).url).searchParams)!;
    expect(verified.filename).toBe("message.eml");
    expect((await h.blobs.get(verified.ref))!.toString("utf8")).toContain("Subject: Big");
  });

  it("a long conversation returns its newest messages and pages back to every older one exactly once", async () => {
    const h = await makeHarness();
    const body = (i: number) => `Message ${i}. ${"Plenty of ordinary words in a long thread. ".repeat(14_000)}`; // about 600 KB each
    let parent: string | undefined;
    for (let i = 0; i < 14; i++) {
      const messageId = `<long-${i}@partner.example.org>`;
      await h.deliver(await mail({ from: "pat@partner.example.org", to: HELLO, subject: "Long thread", messageId, ...(parent ? { inReplyTo: parent } : {}), text: body(i) }), [HELLO]);
      parent = messageId;
    }
    const [c] = (await h.service.listConversations({})).conversations;
    expect(c!.messageCount).toBe(14);

    const first = await handleApi({ method: "GET", path: detailPath(c!.id), query: {}, body: undefined }, alice, h.service);
    expect(first.status).toBe(200);
    expect(lambdaResponseBytes(first.body)).toBeLessThanOrEqual(LAMBDA_RESPONSE_LIMIT);
    const detail = first.body as ConversationDetail;
    expect(detail.messages.length).toBeLessThan(14);
    expect(detail.olderMessagesCursor).toBeDefined();
    expect(detail.messages.every((m) => !m.truncated)).toBe(true);

    const seen = detail.messages.map((m) => m.text.split(".")[0]);
    let cursor = detail.olderMessagesCursor;
    while (cursor) {
      const page = await handleApi({ method: "GET", path: `${detailPath(c!.id)}/messages`, query: { before: cursor }, body: undefined }, alice, h.service);
      expect(page.status).toBe(200);
      expect(lambdaResponseBytes(page.body)).toBeLessThanOrEqual(LAMBDA_RESPONSE_LIMIT);
      const p = page.body as MessagePage;
      expect(p.messages.length).toBeGreaterThan(0);
      seen.unshift(...p.messages.map((m) => m.text.split(".")[0]));
      cursor = p.olderMessagesCursor;
    }
    expect(seen).toEqual(Array.from({ length: 14 }, (_, i) => `Message ${i}`));

    const refused = await handleApi({ method: "GET", path: `${detailPath(c!.id)}/messages`, query: { before: "not-a-cursor" }, body: undefined }, alice, h.service);
    expect(refused.status).toBe(422);
  });

  it("an ordinary conversation is returned whole, without a cursor or truncation", async () => {
    const h = await makeHarness();
    const c = await firstConversation(h, "Small", "<small-1@partner.example.org>");
    const detail = await h.service.getConversation("hello", c.id, alice);
    expect(detail.olderMessagesCursor).toBeUndefined();
    expect(detail.messages[0]).not.toHaveProperty("truncated");
    expect(detail.messages[0]!.text).toContain("Can we meet on Friday?");
  });
});

describe("opening an unread conversation", () => {
  it("stays unread when a message arrives after the detail was read and before it is marked read", async () => {
    const h = await makeHarness();
    const c = await firstConversation(h, "Schedule", "<sched-5@partner.example.org>");
    const markRead = h.store.markRead.bind(h.store);
    h.store.markRead = async (...args: Parameters<typeof markRead>) => {
      await h.deliver(
        await mail({ from: "Pat Lee <pat@partner.example.org>", to: HELLO, subject: "Re: Schedule", inReplyTo: "<sched-5@partner.example.org>", text: "Here is my revised availability." }),
        [HELLO],
      );
      return markRead(...args);
    };
    const detail = await h.service.getConversation("hello", c.id, alice);
    expect(detail.messages).toHaveLength(1);
    expect(await h.store.getConversation("hello", c.id)).toMatchObject({ messageCount: 2, unread: true });
    expect((await h.service.listConversations({ view: "unread" })).conversations.map((x) => x.id)).toEqual([c.id]);
  });

  it("is marked read when nothing arrived meanwhile", async () => {
    const h = await makeHarness();
    const c = await firstConversation(h, "Schedule", "<sched-6@partner.example.org>");
    expect((await h.service.getConversation("hello", c.id, alice)).unread).toBe(false);
    expect(await h.store.getConversation("hello", c.id)).toMatchObject({ unread: false, version: c.version });
  });
});

describe("attachments of a sent message", () => {
  it("each download returns its own file when the message also embeds an image", async () => {
    const h = await makeHarness();
    const pixels = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    const report = Buffer.from("Quarterly report: fixture.\n");
    const res = await h.service.compose(alice, {
      mailboxId: "hello",
      requestKey: key(),
      subject: "Report",
      to: [PAT],
      cc: [],
      html: `<p>Hello</p><img src="data:image/png;base64,${pixels}" alt="Logo">`,
      attachments: [{ filename: "report.txt", contentType: "text/plain", contentBase64: report.toString("base64") }],
    });
    const [m] = (await h.service.getConversation("hello", res.conversation.id, alice)).messages;
    const download = async (index: number) => {
      const link = await h.service.attachmentLink("hello", res.conversation.id, m!.id, index);
      const v = h.blobs.verify(new URL(link.url).searchParams)!;
      return { filename: v.filename, bytes: (await h.blobs.get(v.ref))! };
    };
    const file = m!.attachments.find((a) => a.filename === "report.txt")!;
    expect(file).toMatchObject({ contentType: "text/plain", inline: false, size: report.length });
    expect(await download(file.index)).toEqual({ filename: "report.txt", bytes: report });
    const image = m!.attachments.find((a) => a.contentType === "image/png")!;
    expect(image.inline).toBe(true);
    const img = await download(image.index);
    expect(img.filename).toBe(image.filename);
    expect(img.bytes.equals(Buffer.from(pixels, "base64"))).toBe(true);
  });
});

describe("request keys", () => {
  it("are one key whatever the letter case of the UUID, so a retry never sends twice", async () => {
    const h = await makeHarness();
    const requestKey = "abcdef12-3456-4789-8123-456789abcdef";
    const send = (k: string) =>
      handleApi({ method: "POST", path: "/api/compose", query: {}, body: JSON.stringify({ mailboxId: "hello", requestKey: k, to: [PAT], subject: "Project update", html: "<p>Update</p>" }) }, alice, h.service);
    const first = await send(requestKey);
    const second = await send(requestKey.toUpperCase());
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(h.transport.calls).toHaveLength(1);
    expect((second.body as { attempt: { requestKey: string } }).attempt.requestKey).toBe(requestKey);
    const polled = await handleApi({ method: "GET", path: `/api/send-attempts/${requestKey.toUpperCase()}`, query: {}, body: undefined }, alice, h.service);
    expect(polled).toMatchObject({ status: 200, body: { requestKey, status: "accepted" } });
  });
});

describe("signature defaults under concurrent changes", () => {
  it("two first signatures created at the same time leave exactly one default", async () => {
    const h = await makeHarness();
    await Promise.all([h.service.createSignature(alice, { name: "First", html: "<p>First</p>" }), h.service.createSignature(alice, { name: "Second", html: "<p>Second</p>" })]);
    const mine = await h.service.listSignatures(alice);
    expect(mine).toHaveLength(2);
    expect(mine.filter((s) => s.isDefault)).toHaveLength(1);
  });

  it("two signatures made the default at the same time leave exactly one default", async () => {
    const h = await makeHarness();
    const a = await h.service.createSignature(alice, { name: "A", html: "<p>A</p>" });
    const b = await h.service.createSignature(alice, { name: "B", html: "<p>B</p>" });
    const c = await h.service.createSignature(alice, { name: "C", html: "<p>C</p>" });
    await Promise.all([
      h.service.updateSignature(alice, b.id, { name: "B", html: "<p>B</p>", isDefault: true }),
      h.service.updateSignature(alice, c.id, { name: "C", html: "<p>C</p>", isDefault: true }),
    ]);
    const defaults = (await h.service.listSignatures(alice)).filter((s) => s.isDefault);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]!.id).not.toBe(a.id);
  });
});

describe("a confirmed photo", () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);
  const NOT_AN_IMAGE = Buffer.from("<html><body>not the photo that was checked</body></html>");

  it("keeps serving the checked bytes when its still-valid upload form is used again", async () => {
    const h = await makeHarness();
    const call = async (method: string, path: string, body?: unknown) =>
      (await handleApi({ method, path, query: {}, body: body === undefined ? undefined : JSON.stringify(body) }, alice, h.service)).body as {
        uploadId: string;
        fields: Record<string, string>;
        photoUrl?: string;
      };
    const ticket = await call("POST", "/api/me/photo/upload", { contentType: "image/png", size: PNG.length });
    expect(await h.blobs.acceptUpload(ticket.fields, PNG)).toEqual({ ok: true });
    const confirmed = await call("POST", "/api/me/photo/confirm", { uploadId: ticket.uploadId });
    const served = async (photoUrl: string | undefined) => h.blobs.get(h.blobs.verifyInline(new URL(photoUrl!).searchParams)!.ref);
    expect(await served(confirmed.photoUrl)).toEqual(PNG);

    // The same form, still within its five minutes, uploads other bytes under the declared type.
    expect(await h.blobs.acceptUpload(ticket.fields, NOT_AN_IMAGE)).toEqual({ ok: true });
    expect(await served((await call("GET", "/api/me") as unknown as { profile: { photoUrl?: string } }).profile.photoUrl)).toEqual(PNG);
    // Repeating the confirm (a double click) returns the checked photo, not the new upload.
    expect(await served((await call("POST", "/api/me/photo/confirm", { uploadId: ticket.uploadId })).photoUrl)).toEqual(PNG);
    const team = (await handleApi({ method: "GET", path: "/api/team", query: {}, body: undefined }, alice, h.service)).body as { photoUrl?: string }[];
    expect(await served(team[0]!.photoUrl)).toEqual(PNG);
  });
});

describe("delivery delays and bounces that are not permanent", () => {
  async function sent(h: Harness) {
    const res = await h.service.compose(alice, { mailboxId: "hello", requestKey: key(), subject: "Event fixture", to: [PAT], cc: [], html: "Hello" });
    const event = (eventType: string, extra: Record<string, unknown> = {}) =>
      h.service.applySesEvent({ eventType, mail: { messageId: h.transport.providerIds.at(-1)! }, ...extra });
    const state = async () => ({
      attempt: (await h.service.sendAttempt(alice, res.attempt.requestKey)).status,
      message: (await h.service.getConversation("hello", res.conversation.id, alice)).messages[0]!.sendStatus,
      history: (await h.service.getConversation("hello", res.conversation.id, alice)).history,
    });
    return { event, state };
  }

  it("shows a delivery delay, then the final delivery", async () => {
    const h = await makeHarness();
    const { event, state } = await sent(h);
    // As SES publishes it: deliveryDelay with the delay type and the deferring recipients.
    expect(await event("DeliveryDelay", { deliveryDelay: { delayType: "TransientCommunicationFailure", delayedRecipients: [{ emailAddress: PAT.address }] } })).toBe("updated");
    expect(await state()).toMatchObject({ attempt: "delayed", message: "delayed" });
    expect(await event("Delivery")).toBe("updated");
    expect(await state()).toMatchObject({ attempt: "delivered", message: "delivered" });
    // A late delay notice never undoes a delivery.
    expect(await event("DeliveryDelay")).toBe("ignored");
    expect((await state()).attempt).toBe("delivered");
  });

  it("reports a transient or undetermined bounce as a failed delivery, after a delay too", async () => {
    for (const bounceType of ["Transient", "Undetermined"]) {
      const h = await makeHarness();
      const { event, state } = await sent(h);
      await event("DeliveryDelay");
      expect(await event("Bounce", { bounce: { bounceType } })).toBe("updated");
      const s = await state();
      expect(s).toMatchObject({ attempt: "bounced", message: "bounced" });
      expect(s.history.filter((e) => e.action === "send_failed")).toHaveLength(1);
    }
  });
});

describe("an SES event retried after a write failed partway", () => {
  /** Fails the first transaction that `matches`, once, as a transient storage error. */
  function failOnce(h: Harness, matches: (ops: WriteOp[]) => boolean) {
    const transact = h.store.transact.bind(h.store);
    let failed = false;
    h.store.transact = async (ops: WriteOp[]) => {
      if (!failed && matches(ops)) {
        failed = true;
        throw new Error("Simulated transient write failure");
      }
      return transact(ops);
    };
  }

  it("still records the failure in the history when that write failed the first time", async () => {
    const h = await makeHarness();
    const res = await h.service.compose(alice, { mailboxId: "hello", requestKey: key(), subject: "Bounce fixture", to: [PAT], cc: [], html: "Hello" });
    const bounce = { eventType: "Bounce", bounce: { bounceType: "Permanent" }, mail: { messageId: h.transport.providerIds[0]! } };
    failOnce(h, (ops) => ops.some((op) => op.item.action === "send_failed"));
    await expect(h.service.applySesEvent(bounce)).rejects.toThrow(/Simulated/);
    await h.service.applySesEvent(bounce);
    await h.service.applySesEvent(bounce); // a duplicate delivery of the event adds nothing
    const detail = await h.service.getConversation("hello", res.conversation.id, alice);
    expect(detail.messages[0]!.sendStatus).toBe("bounced");
    expect(detail.history.filter((e) => e.action === "send_failed")).toHaveLength(1);
  });

  it("still writes the provider index when that write failed the first time", async () => {
    const h = await makeHarness();
    h.transport.crashAfterSend = true;
    await expect(h.service.compose(alice, { mailboxId: "hello", requestKey: key(), subject: "Index fixture", to: [PAT], cc: [], html: "Hello" })).rejects.toThrow(/Simulated crash/);
    h.transport.crashAfterSend = false;
    const providerId = h.transport.providerIds[0]!;
    const tags = { "blueprint-message": [h.transport.calls[0]!.tags!["blueprint-message"]!] };
    const send = { eventType: "Send", mail: { messageId: providerId, source: HELLO, tags } };
    failOnce(h, (ops) => ops.some((op) => op.item.type === "sesmsg"));
    await expect(h.service.applySesEvent(send)).rejects.toThrow(/Simulated/);
    await h.service.applySesEvent(send);
    expect(await h.store.getProviderIndex(providerId)).toMatchObject({ providerMessageId: providerId, mailboxId: "hello" });
  });
});

describe("inbound mail with oversized headers", () => {
  it("stores a bounded record and keeps the original whole", async () => {
    const h = await makeHarness();
    const longId = `<${"x".repeat(2100)}@mail.example.org>`;
    const recipients = Array.from({ length: 400 }, (_, i) => `Person Number ${i} <person${i}@example.org>`).join(", ");
    const references = Array.from({ length: 300 }, (_, i) => `<ref-${i}-${"r".repeat(600)}@mail.example.org>`).join(" ");
    const attachments = Array.from({ length: 150 }, (_, i) => ({ filename: `file-${i}.txt`, content: `file ${i}` }));
    const raw = await mail({ from: "pat@partner.example.org", to: HELLO, cc: recipients, subject: "Huge headers", messageId: longId, references, attachments });
    expect((await h.deliver(raw, [HELLO])).stored).toEqual(["hello"]);

    const [c] = (await h.service.listConversations({})).conversations;
    const [m] = (await h.store.getConversationWithItems("hello", c!.id))!.messages;
    expect(m!.cc.length).toBeLessThanOrEqual(50);
    expect(m!.references.length).toBeLessThanOrEqual(50);
    expect(m!.attachments.length).toBeLessThanOrEqual(100);
    expect(Buffer.byteLength(JSON.stringify(m))).toBeLessThan(300_000);
    expect(m!.raw.key).toMatch(/^emails\//); // the original stays in the archive, whole

    // An ID over the 998-byte header line limit is not kept, so it cannot overflow a storage key.
    expect(m!.rfcMessageId).not.toBe(longId);
  });

  it("threads a reply to a Message-ID at the header line limit", async () => {
    const h = await makeHarness();
    const longId = `<${"y".repeat(970)}@mail.example.org>`;
    await h.deliver(await mail({ from: "pat@partner.example.org", to: HELLO, subject: "Long id", messageId: longId }), [HELLO]);
    await h.deliver(await mail({ from: "pat@partner.example.org", to: HELLO, subject: "Re: Long id", inReplyTo: longId }), [HELLO]);
    const list = (await h.service.listConversations({})).conversations;
    expect(list).toHaveLength(1);
    expect(list[0]!.messageCount).toBe(2);
  });
});

describe("distinct deliveries that share a Message-ID", () => {
  it("stores a changed message whose sender reused the Message-ID, and still skips a true duplicate", async () => {
    const h = await makeHarness();
    const id = "<reused-1@notify.example.com>";
    await h.deliver(await mail({ from: "alerts@notify.example.com", to: HELLO, subject: "Status", messageId: id, text: "First notice" }), [HELLO], { sesMessageId: "ses-reuse-a" });
    const changed = await h.deliver(await mail({ from: "alerts@notify.example.com", to: HELLO, subject: "Status", messageId: id, text: "Second notice, new content" }), [HELLO], {
      sesMessageId: "ses-reuse-b",
    });
    expect(changed.stored).toEqual(["hello"]);
    const again = await h.deliver(await mail({ from: "alerts@notify.example.com", to: HELLO, subject: "Status", messageId: id, text: "Second notice, new content" }), [HELLO], {
      sesMessageId: "ses-reuse-c",
    });
    expect(again.skipped).toEqual(["hello"]);

    const [c] = (await h.service.listConversations({})).conversations;
    expect(c).toMatchObject({ messageCount: 2, snippet: "Second notice, new content" });
    const texts = (await h.service.getConversation("hello", c!.id, alice)).messages.map((m) => m.text.trim());
    expect(texts).toEqual(["First notice", "Second notice, new content"]);
    // Each receipt's Open email link leads to the conversation holding it.
    for (const ses of ["ses-reuse-a", "ses-reuse-b", "ses-reuse-c"]) expect((await h.service.findBySesMessage("hello", ses)).conversationId).toBe(c!.id);
  });
});

// Round 2 regressions. Each failed before its fix; see "Consistency guarantees" in docs/blueprint_mail.md.

/** Makes every transaction that writes a message or a conversation row fail (not a condition failure) while `failing.on` is set. */
function failMessageAndConversationWrites(h: Harness): { on: boolean } {
  const failing = { on: true };
  const transact = h.store.transact.bind(h.store);
  h.store.transact = async (ops: WriteOp[]) => {
    if (failing.on && ops.some((op) => op.item.type === "conversation" || op.item.type === "message")) throw new Error("Simulated storage outage");
    return transact(ops);
  };
  return failing;
}

describe("an SES event whose reconciliation write fails", () => {
  it("throws so Lambda retries it, and the retry files a compose once in Sent", async () => {
    const h = await makeHarness();
    const failing = failMessageAndConversationWrites(h);
    const res = await h.service.compose(alice, { mailboxId: "hello", requestKey: key(), subject: "Quarterly check-in", to: [PAT], cc: [], html: "Hello Pat" });
    // The member still sees the accepted send: SES has the message.
    expect(res.attempt.status).toBe("accepted");
    const delivery = { eventType: "Delivery", mail: { messageId: h.transport.providerIds[0]! } };

    await expect(h.service.applySesEvent(delivery)).rejects.toThrow();
    expect(await h.store.getConversation("hello", res.conversation.id)).toBeUndefined();

    failing.on = false;
    expect(await h.service.applySesEvent(delivery)).toBe("updated"); // the retry
    await h.service.applySesEvent(delivery); // and an at-least-once duplicate
    const sent = (await h.service.listConversations({ view: "sent" })).conversations;
    expect(sent.map((c) => c.id)).toEqual([res.conversation.id]);
    expect(sent[0]).toMatchObject({ messageCount: 1, snippet: "Hello Pat", status: "waiting" });
    const detail = await h.service.getConversation("hello", res.conversation.id, alice);
    expect(detail.messages.map((m) => m.sendStatus)).toEqual(["delivered"]);
    expect(detail.history.filter((e) => e.action === "composed")).toHaveLength(1);
  });

  it("throws for a reply too, and the retry counts it once", async () => {
    const h = await makeHarness();
    const c = await firstConversation(h, "Schedule", "<r201-reply@partner.example.org>");
    const failing = failMessageAndConversationWrites(h);
    const res = await h.service.reply(alice, "hello", c.id, { requestKey: key(), to: [PAT], cc: [], html: "Friday works." });
    expect(res.attempt.status).toBe("accepted");
    const send = { eventType: "Send", mail: { messageId: h.transport.providerIds[0]! } };
    await expect(h.service.applySesEvent(send)).rejects.toThrow();
    failing.on = false;
    await h.service.applySesEvent(send);
    await h.service.applySesEvent({ eventType: "Delivery", mail: { messageId: h.transport.providerIds[0]! } });
    expect(await h.store.getConversation("hello", c.id)).toMatchObject({ messageCount: 2, status: "waiting", lastDirection: "outbound", snippet: "Friday works." });
    const detail = await h.service.getConversation("hello", c.id, alice);
    expect(detail.messages.map((m) => m.direction)).toEqual(["inbound", "outbound"]);
    expect(detail.history.filter((e) => e.action === "replied")).toHaveLength(1);
  });
});

describe("threading by an older retained reference", () => {
  it("joins the thread when only the root reference is known and ten newer ones are not", async () => {
    const h = await makeHarness();
    const root = "<r208-root@partner.example.org>";
    await h.deliver(await mail({ from: "pat@partner.example.org", to: HELLO, subject: "Project checkpoint", messageId: root, text: "A known thread" }), [HELLO], { sesMessageId: "r208-a" });
    const newer = Array.from({ length: 10 }, (_, i) => `<r208-missing-${i}@partner.example.org>`);
    await h.deliver(
      await mail({ from: "sam@partner.example.org", to: HELLO, subject: "Re: Project checkpoint", references: [root, ...newer].join(" "), text: "Joining late." }),
      [HELLO],
      { sesMessageId: "r208-b" },
    );
    const [a, b] = await Promise.all(["r208-a", "r208-b"].map((s) => h.service.findBySesMessage("hello", s)));
    expect(b!.conversationId).toBe(a!.conversationId);
    expect((await h.service.listConversations({})).conversations).toHaveLength(1);
  });
});

describe("send status projection under concurrent SES events", () => {
  it("a delay processed alongside a bounce never leaves the message delayed", async () => {
    const h = await makeHarness();
    const res = await h.service.compose(alice, { mailboxId: "hello", requestKey: key(), subject: "Check-in", to: [PAT], cc: [], html: "Hello Pat" });
    const providerId = h.transport.providerIds[0]!;
    let entered!: () => void;
    let release!: () => void;
    const atSettle = new Promise<void>((r) => (entered = r));
    const proceed = new Promise<void>((r) => (release = r));
    const settle = h.store.settleMessage.bind(h.store);
    h.store.settleMessage = (async (...args: Parameters<typeof settle>) => {
      if (args[1] === "delayed") {
        entered();
        await proceed;
      }
      return settle(...args);
    }) as typeof settle;
    const delay = h.service.applySesEvent({ eventType: "DeliveryDelay", mail: { messageId: providerId } });
    await atSettle;
    try {
      await h.service.applySesEvent({ eventType: "Bounce", mail: { messageId: providerId }, bounce: { bounceType: "Transient" } });
    } finally {
      release();
    }
    await delay;
    expect((await h.service.sendAttempt(alice, res.attempt.requestKey)).status).toBe("bounced");
    const detail = await h.service.getConversation("hello", res.conversation.id, alice);
    expect(detail.messages.map((m) => m.sendStatus)).toEqual(["bounced"]);
  });
});

describe("conversation reads bounded by message count", () => {
  it("returns at most 50 messages per response and reads only their bodies; the pages hold every message once", async () => {
    const h = await makeHarness();
    const root = "<r213-root@partner.example.org>";
    await h.deliver(await mail({ from: "pat@partner.example.org", to: HELLO, subject: "Long thread", messageId: root, text: "Message 0" }), [HELLO]);
    for (let i = 1; i < 60; i++) {
      await h.deliver(await mail({ from: "pat@partner.example.org", to: HELLO, subject: "Re: Long thread", inReplyTo: root, references: root, text: `Message ${i}` }), [HELLO]);
    }
    const [c] = (await h.service.listConversations({})).conversations;
    expect(c!.messageCount).toBe(60);
    const get = h.blobs.get.bind(h.blobs);
    let bodyReads = 0;
    h.blobs.get = async (ref) => {
      if (ref.key.startsWith("bodies/")) bodyReads++;
      return get(ref);
    };
    const detail = await h.service.getConversation("hello", c!.id, alice);
    expect(detail.messages).toHaveLength(50);
    expect(bodyReads).toBeLessThanOrEqual(50);
    expect(detail.olderMessagesCursor).toBeDefined();
    const texts = detail.messages.map((m) => m.text.trim());
    let cursor = detail.olderMessagesCursor;
    while (cursor) {
      const page = await h.service.messagePage("hello", c!.id, cursor);
      expect(page.messages.length).toBeLessThanOrEqual(50);
      texts.unshift(...page.messages.map((m) => m.text.trim()));
      cursor = page.olderMessagesCursor;
    }
    expect(texts).toEqual(Array.from({ length: 60 }, (_, i) => `Message ${i}`));
  });
});

describe("the From organisation the web app shows", () => {
  it("GET /api/me returns the configured sender organisation", async () => {
    expect((await (await makeHarness()).service.me(alice)).senderOrganization).toBe("Stevens Blueprint");
    expect((await (await makeHarness({ senderOrganization: "Example Org" })).service.me(alice)).senderOrganization).toBe("Example Org");
  });
});
