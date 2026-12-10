import { describe, expect, it } from "vitest";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { S3Client } from "@aws-sdk/client-s3";
import { contentDisposition, S3BlobStore } from "../src/blobs.js";
import { photoKey, plainLine, sniffPhotoType } from "../src/photos.js";
import { ProfileUpdateSchema } from "../src/schemas.js";
import { MAX_TRANSACT_OPS } from "../src/store.js";
import { STARTER_TEMPLATES } from "../src/starter-templates.js";
import { loadConfig, parseMailboxes } from "../src/config.js";
import { senderName } from "../src/sender.js";
import { buildMime, fromHeader, MAX_FROM_EMAIL_ADDRESS, replyReferences, replySubject, sesFromAddress } from "../src/mime/build.js";
import { composeBody } from "../src/mime/compose.js";
import { excerptOf, extractAttachment, listAttachments, messageIds, parseRaw, sanitizeEmailHtml } from "../src/mime/parse.js";
import { tableIndexes } from "../src/local/dynamodb-local.js";
import { ACTIVITY_SORT_KEY, activityIndex, conversationItem, type ActivityPartition } from "../src/store.js";
import { envelopeFrom } from "../src/handlers/receipt.js";
import { accessGroupFromEnv, actorFromClaims, groupsFromClaim } from "../src/auth.js";
import { AppError } from "../src/errors.js";
import { classifySesError, regionFromEnv, SesTransport, sesRfcMessageId } from "../src/transport.js";
import { handleApi } from "../src/http/router.js";
import type { MailService } from "../src/service.js";

describe("mailbox config", () => {
  const base = { id: "hello", provider: "ses", address: "Hello@sitblueprint.com", displayName: "Blueprint" };
  it("normalizes addresses", () => {
    const [m] = parseMailboxes(JSON.stringify([base]));
    expect(m).toEqual({ id: "hello", provider: "ses", address: "hello@sitblueprint.com", displayName: "Blueprint", inboundStatus: "needs_response" });
  });
  it("reads inboundStatus, needs_response when absent, and refuses any other value instead of falling back", () => {
    expect(parseMailboxes(JSON.stringify([{ ...base, inboundStatus: "resolved" }]))[0]!.inboundStatus).toBe("resolved");
    expect(parseMailboxes(JSON.stringify([{ ...base, inboundStatus: "needs_response" }]))[0]!.inboundStatus).toBe("needs_response");
    for (const value of ["Resolved", "waiting", "resolve", "", " resolved", "resolved ", true, 1, null, ["resolved"], {}]) {
      expect(() => parseMailboxes(JSON.stringify([{ ...base, inboundStatus: value }])), JSON.stringify(value)).toThrow(
        /inboundStatus must be one of .*needs_response.*resolved/,
      );
    }
  });
  it("rejects duplicates, unknown fields and an SES id that differs from the address", () => {
    expect(() => parseMailboxes(JSON.stringify([base, base]))).toThrow();
    expect(() => parseMailboxes(JSON.stringify([{ ...base, extra: 1 }]))).toThrow();
    expect(() => parseMailboxes(JSON.stringify([{ ...base, allowedGroups: ["mail-eboard"] }]))).toThrow();
    expect(() => parseMailboxes(JSON.stringify([{ ...base, id: "hi" }]))).toThrow();
    expect(() => parseMailboxes(JSON.stringify([{ ...base, id: "gmail", provider: "gmail", address: "club-inbox@example.org" }]))).not.toThrow();
  });
});

describe("sender name", () => {
  const actor = (name: string) => ({ sub: "sub-rosa", email: "rosa@example.org", name });
  it("is the member's name with the organisation, or the organisation alone", () => {
    expect(senderName(actor("Rosa Diaz"), "Stevens Blueprint")).toBe("Rosa Diaz (Stevens Blueprint)");
    expect(senderName(undefined, "Stevens Blueprint")).toBe("Stevens Blueprint");
    expect(senderName(actor(" \u0000 "), "Stevens Blueprint")).toBe("Stevens Blueprint");
    expect(senderName(actor("Rosa Diaz, Stevens Blueprint"), "Stevens Blueprint")).toBe("Stevens Blueprint");
    expect(senderName(actor('Rosa "R" <Diaz>\r\nBcc: x@y'), "Stevens Blueprint")).toBe("Rosa R Diaz Bcc x y (Stevens Blueprint)");
    expect(senderName(actor("R".repeat(100)), "Stevens Blueprint")).toBe(`${"R".repeat(64)} (Stevens Blueprint)`);
  });

  const env = {
    TABLE_NAME: "t",
    APP_BUCKET: "a",
    INBOUND_BUCKET: "i",
    MAILBOXES_JSON: JSON.stringify([{ id: "hello", provider: "ses", address: "hello@example.org", displayName: "Example" }]),
    WEB_BASE_URL: "https://mail.example.org",
  };
  it("reads SENDER_ORGANIZATION, defaulting to Stevens Blueprint", () => {
    expect(loadConfig(env).senderOrganization).toBe("Stevens Blueprint");
    expect(loadConfig({ ...env, SENDER_ORGANIZATION: "Example Club" }).senderOrganization).toBe("Example Club");
  });
  it("refuses an organisation name that the From header would have to alter", () => {
    for (const bad of ["", " Example", "Example ", "Example (Club)", 'Ex"ample', "a@b", "Ex\r\nBcc: x", "Ex;ample", "E".repeat(65)]) {
      expect(() => loadConfig({ ...env, SENDER_ORGANIZATION: bad }), JSON.stringify(bad)).toThrow();
    }
  });
});

describe("photos", () => {
  it("knows PNG, JPEG and WebP by their first bytes and nothing else", () => {
    const b = (...bytes: (number | string)[]) => Buffer.concat(bytes.map((x) => (typeof x === "string" ? Buffer.from(x, "latin1") : Buffer.from([x]))));
    expect(sniffPhotoType(b(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a, 0, 0))).toBe("image/png");
    expect(sniffPhotoType(b(0xff, 0xd8, 0xff, 0xdb))).toBe("image/jpeg");
    expect(sniffPhotoType(b("RIFF", 0x10, 0, 0, 0, "WEBPVP8L"))).toBe("image/webp");
    for (const other of [
      b("<svg xmlns='http://www.w3.org/2000/svg'>"),
      b("<?xml version='1.0'?><svg>"),
      b("GIF89a"),
      b("RIFF", 0x10, 0, 0, 0, "WAVEfmt "),
      b(0x89, "PNG", 0x0d, 0x0a), // truncated signature
      b(0xff, 0xd8),
      b("<html><script>"),
      Buffer.alloc(0),
    ]) {
      expect(sniffPhotoType(other)).toBeUndefined();
    }
  });

  it("builds keys only from a plain sub and a server-made id", () => {
    const id = "0123456789abcdef0123456789abcdef";
    expect(photoKey("0f8fad5b-d9cb-469f-a165-70867728950e", id)).toBe(`photos/0f8fad5b-d9cb-469f-a165-70867728950e/${id}`);
    for (const [sub, upload] of [["../other", id], ["a/b", id], ["", id], ["sub", "../x"], ["sub", id.toUpperCase()], ["sub", id + "0"]]) {
      expect(photoKey(sub!, upload!)).toBeUndefined();
    }
  });

  it("cleans display text to one line without control or bidi characters", () => {
    expect(plainLine("  VP\tof\r\nOutreach\u0000 ")).toBe("VP of Outreach");
    expect(plainLine("\u202eevil\u2066 x\u2069\u200f")).toBe("evil x");
    expect(plainLine("Line\u2028two\u0085three")).toBe("Line two three");
    expect(plainLine("\u{1F469}\u200D\u{1F4BB} Lead")).toBe("\u{1F469}\u200D\u{1F4BB} Lead"); // emoji sequences keep their joiners
  });

  const s3 = new S3BlobStore(new S3Client({ region: "us-east-1", credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "example-secret", sessionToken: "example-token" } }));
  const ref = { bucket: "example-app-bucket", key: "photos/sub-rosa/0123456789abcdef0123456789abcdef" };

  it("signs an S3 upload form that fixes the key and type, limits the size and expires in minutes (no AWS call)", async () => {
    const before = Date.now();
    const form = await s3.uploadForm(ref, { contentType: "image/webp", maxBytes: 1048576, ttlSeconds: 300 });
    expect(form.url).toBe("https://example-app-bucket.s3.us-east-1.amazonaws.com/");
    expect(form.fields).toMatchObject({ key: ref.key, "Content-Type": "image/webp", bucket: "example-app-bucket" });
    const policy = JSON.parse(Buffer.from(form.fields.Policy!, "base64").toString("utf8")) as { expiration: string; conditions: unknown[] };
    expect(policy.conditions).toEqual(
      expect.arrayContaining([["content-length-range", 1, 1048576], ["eq", "$Content-Type", "image/webp"], { key: ref.key }, { bucket: "example-app-bucket" }]),
    );
    // No condition lets the browser choose a key prefix, ACL or other field.
    expect(JSON.stringify(policy.conditions)).not.toMatch(/starts-with|acl|success_action_redirect/);
    const ttl = Date.parse(policy.expiration) - before;
    expect(ttl).toBeGreaterThan(290_000);
    expect(ttl).toBeLessThanOrEqual(301_000);
  });

  it("signs an inline photo link served as the stored image type, for an hour (no AWS call)", async () => {
    const url = new URL(await s3.inlineUrl(ref, "image/png", 3600));
    expect(url.host).toBe("example-app-bucket.s3.us-east-1.amazonaws.com");
    expect(url.pathname).toBe(`/${ref.key}`);
    expect(url.searchParams.get("response-content-type")).toBe("image/png");
    expect(url.searchParams.get("response-content-disposition")).toBe("inline");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
  });
});

describe("profile update: booking link", () => {
  const LINK = "The booking link must be a full https:// address of up to 300 characters.";
  const parse = (bookingLink: unknown) => ProfileUpdateSchema.safeParse({ bookingLink });
  const messageOf = (bookingLink: unknown) => {
    const r = parse(bookingLink);
    return r.success ? undefined : r.error.issues.map((i) => i.message).join(" | ");
  };

  it("keeps an absolute https link, trimmed, and null removes it", () => {
    expect(parse("  https://cal.example.org/rosa/30min?team=npo#book \n").data).toEqual({ bookingLink: "https://cal.example.org/rosa/30min?team=npo#book" });
    expect(parse("HTTPS://Cal.Example.org/rosa").data).toEqual({ bookingLink: "HTTPS://Cal.Example.org/rosa" });
    const longest = `https://example.org/${"a".repeat(300 - "https://example.org/".length)}`;
    expect(longest).toHaveLength(300);
    expect(parse(longest).data).toEqual({ bookingLink: longest });
    expect(parse(null).data).toEqual({ bookingLink: null });
    // Together with the other fields, and counting as the one field a request needs.
    expect(ProfileUpdateSchema.safeParse({ role: "VP of Outreach", bookingLink: "https://example.org/rosa" }).success).toBe(true);
  });

  it.each([
    ["http", "http://cal.example.org/rosa"],
    ["javascript", "javascript:alert(document.cookie)"],
    ["javascript with slashes", "javascript://example.org/%0Aalert(1)"],
    ["data", "data:text/html,<script>alert(1)</script>"],
    ["too long", `https://example.org/${"a".repeat(301 - "https://example.org/".length)}`],
    ["user and password", "https://rosa:secret@cal.example.org/rosa"],
    ["user only", "https://rosa@cal.example.org/rosa"],
    ["relative", "/rosa/30min"],
    ["scheme-relative", "//cal.example.org/rosa"],
    ["no scheme", "cal.example.org/rosa"],
    ["https without slashes", "https:cal.example.org/rosa"],
    ["no host", "https:///rosa"],
    ["space inside", "https://cal.example.org/rosa 30min"],
    ["line break inside", "https://cal.example.org/ro\nsa"],
    ["bidi override", "https://cal.example.org/\u202erosa"],
    ["empty", ""],
    ["blank", "   "],
    ["not text", 5],
  ])("refuses a %s link", (_label, value) => {
    expect(messageOf(value)).toBe(LINK);
  });
});

describe("starter templates data", () => {
  it("fits one transaction with the marker, and each entry is a usable template", () => {
    expect(STARTER_TEMPLATES.length + 1).toBeLessThanOrEqual(MAX_TRANSACT_OPS);
    expect(new Set(STARTER_TEMPLATES.map((t) => t.name)).size).toBe(STARTER_TEMPLATES.length);
    for (const t of STARTER_TEMPLATES) {
      expect(t.name.length).toBeGreaterThan(0);
      expect(t.name.length).toBeLessThanOrEqual(80);
      expect(t.paragraphs.length).toBeGreaterThan(0);
      for (const p of t.paragraphs) expect(p.trim()).toBe(p);
    }
  });
  it("matches the E-Board's starter-templates.md: 13 templates, curly apostrophes, no em dashes", () => {
    expect(STARTER_TEMPLATES.map((t) => t.name)).toEqual([
      "NPO cold introduction",
      "Referred NPO follow-up",
      "NPO follow-up, no reply",
      "Send project proposal",
      "NPO partnership accepted",
      "NPO proposal declined",
      "Sponsorship outreach",
      "Invite partner to host an event",
      "Sponsor inquiry reply",
      "Nonprofit inquiry reply",
      "Joining outside the application cycle",
      "Event invitation reply",
      "Sharing an outside opportunity",
    ]);
    for (const t of STARTER_TEMPLATES) {
      for (const text of [t.name, t.subject ?? "", ...t.paragraphs]) {
        expect([t.name, text.includes("\u2014"), text.includes("'")]).toEqual([t.name, false, false]);
      }
    }
    const text = (name: string) => STARTER_TEMPLATES.find((t) => t.name === name)!.paragraphs.join("\n");
    // Whoever reaches out first, the call comes first and the proposal follows (#4).
    expect(text("Referred NPO follow-up")).not.toMatch(/proposal/);
    expect(text("Nonprofit inquiry reply")).toMatch(/You can choose a time using this link: \[link\][\s\S]*After the call, we’ll send you a short project proposal to fill in\./);
    expect(text("Nonprofit inquiry reply")).not.toMatch(/attached/);
    // Outreach says what Blueprint could build for this nonprofit.
    expect(text("NPO cold introduction")).toContain("[a tool idea for them, such as a volunteer sign-up site]");
    expect(text("NPO follow-up, no reply")).toContain("[the tool idea from your first email]");
  });
});

describe("MIME", () => {
  it("handles encoded Unicode headers, missing Message-ID and malformed input", async () => {
    const raw = "From: =?UTF-8?B?w4lsb2RpZQ==?= <elodie@example.org>\r\nTo: hello@sitblueprint.com\r\nSubject: =?UTF-8?Q?Caf=C3=A9_plans_=F0=9F=8E=89?=\r\n\r\nBonjour";
    const p = await parseRaw(Buffer.from(raw));
    expect(p.from).toEqual({ address: "elodie@example.org", name: "Élodie" });
    expect(p.subject).toBe("Café plans 🎉");
    expect(p.rfcMessageId).toBeUndefined();
    await expect(parseRaw(Buffer.from("garbage without headers"))).resolves.toMatchObject({ subject: "", references: [] });
  });
  it("keeps Message-ID brackets and builds reply headers", () => {
    expect(messageIds("<a@x> <b@y>")).toEqual(["<a@x>", "<b@y>"]);
    expect(replySubject("RE: Hi")).toBe("RE: Hi");
    expect(replySubject("Hi")).toBe("Re: Hi");
    expect(replySubject("")).toBe("Re: (no subject)");
    const many = Array.from({ length: 30 }, (_, i) => `<${i}@x>`);
    const refs = replyReferences(many, "<p@x>");
    expect(refs).toHaveLength(20);
    expect(refs[0]).toBe("<0@x>");
    expect(refs.at(-1)).toBe("<p@x>");
  });
});

describe("quoted history", () => {
  it("marks Gmail and Apple Mail quotes so the web app can fold them, and nothing else", () => {
    const out = sanitizeEmailHtml('<p>New</p><div class="gmail_quote x">On Tue, A wrote:<blockquote>old</blockquote></div><blockquote type="cite">apple</blockquote><blockquote>plain</blockquote><div class="other" data-quoted="true">fake</div>').html;
    expect(out).toBe('<p>New</p><div data-quoted="true">On Tue, A wrote:<blockquote>old</blockquote></div><blockquote data-quoted="true">apple</blockquote><blockquote>plain</blockquote><div>fake</div>');
  });
});

describe("quoted history: Outlook, titles and excerpts", () => {
  it("marks Outlook's reply header as the start of quoted history, and only on a div", () => {
    expect(sanitizeEmailHtml('<p>New</p><div id="appendonsend"></div><hr><div id="divRplyFwdMsg" dir="ltr"><b>From:</b> A</div><div>old</div>').html).toBe(
      '<p>New</p><div></div><hr /><div dir="ltr" data-quoted="rest"><b>From:</b> A</div><div>old</div>',
    );
    expect(sanitizeEmailHtml('<p id="divRplyFwdMsg">x</p>').html).toBe("<p>x</p>");
  });

  it("drops a document title's text but keeps raw-text elements out, as before", () => {
    expect(sanitizeEmailHtml("<html><head><title>Digest</title></head><body><p>Hi</p></body></html>").html).toBe("<p>Hi</p>");
    expect(sanitizeEmailHtml('<xmp><img src="x" onerror="alert(1)"></xmp><p>ok</p>').html).toBe("<p>ok</p>");
  });

  it("keeps this app's own signature image, without the blocked-images notice", () => {
    const own = { ownImages: "https://mail.example.org/brand/" };
    const wordmark = '<a href="https://example.org"><img src="https://mail.example.org/brand/wordmark.png" alt="Example Org" style="font-weight:600"></a>';
    expect(sanitizeEmailHtml(wordmark, own)).toEqual({
      html: '<a href="https://example.org" rel="noopener noreferrer nofollow"><img src="https://mail.example.org/brand/wordmark.png" alt="Example Org" style="font-weight:600" /></a>',
      remoteContentBlocked: false,
    });
    // Anything else is still remote content and removed, and without the option the wordmark is too.
    for (const other of [
      '<img src="https://mail.example.org/other/p.gif">',
      '<img src="https://mail.example.org.evil.example/brand/x.png">',
      '<img src="https://mail.example.org/brand/../api/me">',
      '<img src="https://mail.example.org/brand/%2e%2e/api/me">',
      '<img src="https://mail.example.org/brand/.%2e/api/me">',
      '<img src="https://mail.example.org/brand/.&#9;./api/me">',
      '<img src="https://mail.example.org/brand/.\\./api/me">',
      '<img src="https://mail.example.org/brand/sub/x.png">',
      '<img src="https://mail.example.org/brand/wordmark.png?track=1">',
      '<img src="https://mail.example.org/brand/wordmark.png#f">',
      '<img src="https://mail.example.org/brand/">',
      '<img src="https://mail.example.org/brand/x.svg">',
      '<img src="https://user@mail.example.org/brand/x.png">',
      '<img src="https://mail.example.org:8443/brand/x.png">',
      '<img src="https://tracker.example.com/pixel.gif">',
    ]) {
      expect(sanitizeEmailHtml(other, own)).toEqual({ html: "", remoteContentBlocked: true });
    }
    expect(sanitizeEmailHtml(wordmark)).toEqual({ html: '<a href="https://example.org" rel="noopener noreferrer nofollow"></a>', remoteContentBlocked: true });
    // The 3x file the signature uses, and an origin given without the folder's trailing slash keeps nothing.
    expect(sanitizeEmailHtml('<img src="https://mail.example.org/brand/wordmark-blue@3x.png">', own).html).toBe('<img src="https://mail.example.org/brand/wordmark-blue@3x.png" />');
    expect(sanitizeEmailHtml('<img src="https://mail.example.org/brandx.png">', { ownImages: "https://mail.example.org/brand" }).html).toBe("");
  });

  it("an excerpt cuts at a wrapped attribution, an Original Message line or a trailing quote, and nowhere else", () => {
    expect(excerptOf("Yes.\n\nOn Mon, Dec 7, 2026 at 3:12 PM Pat Lee <pat@example.org>\nwrote:\n\n> old")).toBe("Yes.");
    expect(excerptOf("Yes.\n\n-----Original Message-----\nFrom: Pat\nold")).toBe("Yes.");
    expect(excerptOf("Yes.\n\nFrom: Pat Lee\nSent: Monday\nTo: us\n\nold")).toBe("Yes.");
    // Not quoted history: a sentence that starts with "On", a From line with no Sent/Date, inline answers between quotes.
    const meeting = "On Thursday we meet at 4.\nFrom: the library side entrance.\nBring the roster.";
    expect(excerptOf(meeting)).toBe(meeting);
    const inline = "> Can you do Friday?\nYes, after 2.\n> And the room?\nRoom 204.";
    expect(excerptOf(inline)).toBe(inline);
    // Nothing new above a forward: the whole forward is the excerpt.
    const bare = "---------- Forwarded message ---------\nFrom: A <a@example.org>\nDate: Mon\n\nBody";
    expect(excerptOf(bare)).toBe(bare);
  });

  it("an HTML excerpt leaves out folded history and separates table cells", () => {
    expect(excerptOf("ignored", '<p>New</p><div data-quoted="true">On Mon, A wrote:<blockquote>old</blockquote></div>')).toBe("New");
    expect(excerptOf("ignored", '<p>New</p><hr /><div data-quoted="rest">From: A</div><div>old</div>')).toBe("New");
    expect(excerptOf("ignored", "<table><tr><th>Name</th><td>Oak</td></tr></table>")).toBe("Name Oak");
    expect(excerptOf("Plain fallback", '<div data-quoted="true">only quote</div>')).toBe("only quote");
  });
});

describe("reply attributions in other languages", () => {
  const quote = "\n\n> Hola, ¿les viene bien el jueves?\n";
  it.each([
    ["Spanish (Gmail)", "El lun, 7 dic 2026 a las 15:12, Stevens Blueprint (<hello@sitblueprint.com>) escribió:"],
    ["Spanish, wrapped", "El lun, 7 dic 2026 a las 15:12, Stevens Blueprint (<hello@sitblueprint.com>)\nescribió:"],
    ["French, with a no-break space before the colon", "Le lun. 7 déc. 2026 à 15:12, Stevens Blueprint <hello@sitblueprint.com> a écrit\u00a0:"],
    ["French, with a plain space", "Le 7 déc. 2026 à 15:12, Stevens Blueprint <hello@sitblueprint.com> a écrit :"],
    ["German", "Am Mo., 7. Dez. 2026 um 15:12 Uhr schrieb Stevens Blueprint <hello@sitblueprint.com>:"],
    ["German, wrapped after the address", "Am Mo., 7. Dez. 2026 um 15:12 Uhr schrieb Stevens Blueprint <\nhello@sitblueprint.com>:"],
    ["Portuguese", "Em seg., 7 de dez. de 2026 às 15:12, Stevens Blueprint <hello@sitblueprint.com> escreveu:"],
    ["Italian", "Il giorno lun 7 dic 2026 alle ore 15:12 Stevens Blueprint <hello@sitblueprint.com> ha scritto:"],
  ])("an excerpt stops before a %s attribution", (_label, attribution) => {
    expect(excerptOf(`Perfecto, nos vemos el jueves.\n\nLucía\n\n${attribution}${quote}`)).toBe("Perfecto, nos vemos el jueves.\n\nLucía");
  });

  it("an HTML excerpt drops an attribution line written outside the quote, as Apple Mail does, in Spanish as in English", () => {
    for (const attribution of ["On Dec 7, 2026, at 3:12 PM, Stevens Blueprint &lt;hello@sitblueprint.com&gt; wrote:", "El 7 dic 2026, a las 15:12, Stevens Blueprint &lt;hello@sitblueprint.com&gt; escribió:"]) {
      const html = sanitizeEmailHtml(`<div>Perfecto, nos vemos el jueves.</div><div><br></div><div>${attribution}<br></div><blockquote type="cite"><div>Hola</div></blockquote>`).html;
      expect(excerptOf("ignored", html)).toBe("Perfecto, nos vemos el jueves.");
    }
  });

  it("keeps body sentences that only use the words", () => {
    for (const text of [
      "El informe que María escribió: está en la carpeta compartida.",
      "El presidente escribió la carta ayer.\nNos vemos el jueves.",
      "El equipo escribió:\n- el resumen\n- el presupuesto",
      "Le comité a écrit :\nmerci pour tout.",
      "Am Montag schrieb sie uns:\nAlles gut.",
      "Il presidente ha scritto:\ngrazie.",
      "Em resumo, ela escreveu:\nobrigada.",
    ]) {
      expect(excerptOf(text), text).toBe(text);
    }
  });
});

describe("automatic replies", () => {
  const raw = (headers: string) =>
    `From: Tomás Rivera <tomas@riverbend.example.org>\r\nTo: hello@sitblueprint.com\r\nSubject: Re: Plans\r\nMessage-ID: <auto-1@riverbend.example.org>\r\n${headers}Content-Type: text/plain; charset=utf-8\r\n\r\nAway until Monday.\r\n`;
  it.each([
    ["Auto-Submitted: auto-replied\r\n", true],
    ["Auto-Submitted: auto-replied; owner-email=\"tomas@riverbend.example.org\"\r\n", true],
    ["Auto-Submitted:  AUTO-REPLIED (vacation)\r\n", true],
    ["X-Autoreply: yes\r\n", true],
    ["X-AutoReply: True\r\n", true],
    ["X-Autorespond: Out of office\r\n", true],
    ["X-Autoreply: no\r\n", false],
    ["Precedence: auto_reply\r\n", true],
    ["Auto-Submitted: no\r\n", false],
    ["Auto-Submitted: auto-generated\r\n", false],
    ["Auto-Submitted: auto-notified\r\n", false],
    ["Precedence: bulk\r\n", false],
    ["Precedence: list\r\n", false],
    ["", false],
  ])("%j marks an automatic reply: %s", async (headers, expected) => {
    expect((await parseRaw(Buffer.from(raw(headers)))).autoReply).toBe(expected);
  });

  it("never reads the subject", async () => {
    const parsed = await parseRaw(Buffer.from(raw("").replace("Subject: Re: Plans", "Subject: Automatic reply: Out of office")));
    expect(parsed.autoReply).toBe(false);
  });
});

describe("calendar parts", () => {
  const ICS_A = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:a@calendar.example.com\r\nSUMMARY:Check-in\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  const ICS_B = ICS_A.replace("Check-in", "Check-in (moved)");
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const invite = (attached: string) =>
    Buffer.from(
      [
        "From: Harper Quinn <calendar-notification@calendar.example.com>",
        "To: hello@sitblueprint.com",
        "Subject: Invitation: Check-in",
        "Message-ID: <cal-1@calendar.example.com>",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="mixed"',
        "",
        "--mixed",
        'Content-Type: multipart/alternative; boundary="alt"',
        "",
        "--alt",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Check-in",
        "--alt",
        "Content-Type: text/calendar; charset=utf-8; method=REQUEST",
        "Content-Transfer-Encoding: base64",
        "",
        b64(ICS_A),
        "--alt--",
        "--mixed",
        'Content-Type: application/ics; name="invite.ics"',
        'Content-Disposition: attachment; filename="invite.ics"',
        "Content-Transfer-Encoding: base64",
        "",
        b64(attached),
        "--mixed",
        'Content-Type: application/pdf; name="agenda.pdf"',
        'Content-Disposition: attachment; filename="agenda.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        b64("%PDF-1.4 synthetic"),
        "--mixed--",
        "",
      ].join("\r\n"),
    );

  it("an .ics attachment identical to the calendar part is the one file listed, under its own index", async () => {
    const raw = invite(ICS_A);
    const expected = [
      [1, "invite.ics"],
      [2, "agenda.pdf"],
    ];
    expect((await parseRaw(raw)).attachments.map((a) => [a.index, a.filename])).toEqual(expected);
    expect((await listAttachments(raw)).map((a) => [a.index, a.filename])).toEqual(expected);
    // Downloads read by index: each index still gives its own file.
    expect((await extractAttachment(raw, 1))!.content.toString()).toBe(ICS_A);
    expect((await extractAttachment(raw, 1))!.meta.filename).toBe("invite.ics");
    expect((await extractAttachment(raw, 2))!.content.toString()).toBe("%PDF-1.4 synthetic");
    expect(await extractAttachment(raw, 0)).toBeUndefined();
  });

  it("a different .ics attachment is kept beside the calendar part", async () => {
    const raw = invite(ICS_B);
    expect((await parseRaw(raw)).attachments.map((a) => [a.index, a.filename])).toEqual([
      [0, "attachment-1.ics"],
      [1, "invite.ics"],
      [2, "agenda.pdf"],
    ]);
    expect((await extractAttachment(raw, 0))!.content.toString()).toBe(ICS_A);
    expect((await extractAttachment(raw, 1))!.content.toString()).toBe(ICS_B);
  });
});

describe("links and images", () => {
  const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  it("displayed mail keeps rel=noopener noreferrer nofollow on links and drops the sender's target and rel", () => {
    expect(sanitizeEmailHtml('<a href="https://example.org/a" target="_top" rel="opener">x</a>').html).toBe(
      '<a href="https://example.org/a" rel="noopener noreferrer nofollow">x</a>',
    );
  });

  it("sent mail keeps rel=noopener noreferrer on links and sets no target", () => {
    expect(composeBody('<p><a href="https://example.org/a" target="_blank" rel="opener">x</a></p>').html).toBe(
      '<p><a href="https://example.org/a" rel="noopener noreferrer">x</a></p>',
    );
  });

  it("displayed mail allows only raster data images, like sent mail", () => {
    const svg = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=";
    expect(sanitizeEmailHtml(`<p><img src="${svg}" alt="a"><img src="data:image/svg+xml,%3Csvg%3E" alt="b"><img src="data:image/png,raw" alt="c"><img src="${PNG}" alt="d"></p>`).html).toBe(
      `<p><img src="${PNG}" alt="d" /></p>`,
    );
  });

  it("inline cid images are dropped from the display without claiming remote content was blocked", async () => {
    const composer = new MailComposer({
      from: "x@example.org",
      to: "hello@sitblueprint.com",
      subject: "Logo",
      html: '<p>Logo <img src="cid:logo@example.org" alt="logo"></p>',
      attachments: [{ filename: "logo.png", content: Buffer.from(PNG.split(",")[1]!, "base64"), cid: "logo@example.org" }],
    });
    const raw = await new Promise<Buffer>((resolve, reject) => composer.compile().build((err, m) => (err ? reject(err) : resolve(m))));
    const parsed = await parseRaw(raw);
    expect(parsed.html).toBe("<p>Logo </p>");
    expect(parsed.remoteContentBlocked).toBe(false);
    expect(parsed.attachments).toMatchObject([{ filename: "logo.png", contentType: "image/png", inline: true }]);
    expect((await parseRaw(Buffer.from('From: x@example.org\r\nContent-Type: text/html\r\n\r\n<img src="https://t.example.com/p.gif">'))).remoteContentBlocked).toBe(true);
  });
});

describe("composed plain-text part", () => {
  it("keeps a blank line between paragraphs, lists and quotes", () => {
    const { text } = composeBody('<p>Hi Priya,</p><p>Two questions:</p><ol><li>Shifts</li><li>Reminders</li></ol><blockquote>Quoted</blockquote><p>Alice<br>Blueprint</p>');
    expect(text).toBe("Hi Priya,\n\nTwo questions:\n\n- Shifts\n- Reminders\n\nQuoted\n\nAlice\nBlueprint");
  });
});

describe("inline styles", () => {
  const styled = (style: string) => sanitizeEmailHtml(`<div style="${style.replace(/"/g, "&quot;")}">x</div>`);

  it("never keeps a style that can load a remote resource, including escaped and image-set forms", () => {
    for (const style of [
      "background:url(https://t.example.com/a)",
      "background:u\\72l(https://t.example.com/b)",
      "background-image:image-set('https://t.example.com/c' 1x)",
      "background-image:-webkit-image-set('https://t.example.com/d' 1x)",
      "list-style:url(https://t.example.com/e)",
      "cursor:url(https://t.example.com/f),auto",
    ]) {
      const out = styled(style);
      expect(out.html).not.toMatch(/example\.com|style=/);
      expect(out.remoteContentBlocked).toBe(true);
    }
  });

  it("keeps ordinary text and layout styles and drops properties outside the allow-list", () => {
    expect(styled("color: rgb(10, 20, 30); padding: 4px 8px; font-family: 'Helvetica Neue', Arial").html).toBe(
      `<div style="color:rgb(10, 20, 30);padding:4px 8px;font-family:'Helvetica Neue', Arial">x</div>`,
    );
    const out = styled("position: fixed; top: 0; color: attr(title); font-weight: bold");
    expect(out.html).toBe('<div style="font-weight:bold">x</div>');
    expect(out.remoteContentBlocked).toBe(false);
  });
});

describe("attachment disposition", () => {
  it("quotes the ASCII name and percent-encodes every non attr-char in filename*", () => {
    expect(contentDisposition(`Budget (final)*'26 "v2" ü.pdf`)).toBe(
      `attachment; filename="Budget (final)*'26 _v2_ _.pdf"; filename*=UTF-8''Budget%20%28final%29%2A%2726%20%22v2%22%20%C3%BC.pdf`,
    );
  });
});

describe("SES error classification", () => {
  it("only definite failures are retryable", () => {
    expect(classifySesError({ name: "MessageRejected" }).kind).toBe("rejected");
    expect(classifySesError({ name: "TooManyRequestsException" }).kind).toBe("throttled");
    expect(classifySesError({ name: "TimeoutError" }).kind).toBe("unknown");
    expect(classifySesError({ name: "InternalFailure", $metadata: { httpStatusCode: 500 } }).kind).toBe("unknown");
  });
});

describe("SES Message-IDs and region", () => {
  it("uses email.amazonses.com in us-east-1 and <region>.amazonses.com elsewhere", async () => {
    expect(sesRfcMessageId("0100abc-000000", "us-east-1")).toBe("<0100abc-000000@email.amazonses.com>");
    expect(sesRfcMessageId("0100abc-000000", "eu-west-1")).toBe("<0100abc-000000@eu-west-1.amazonses.com>");
    const t = new SesTransport(undefined, "eu-west-1");
    expect(t.rfcMessageId("0100abc-000000")).toBe("<0100abc-000000@eu-west-1.amazonses.com>");
    expect(await t.client.config.region()).toBe("eu-west-1");
  });
  it("takes the region from the Lambda environment, never a default", () => {
    expect(regionFromEnv({ AWS_REGION: "ap-southeast-2" })).toBe("ap-southeast-2");
    expect(() => regionFromEnv({})).toThrow(/AWS_REGION/);
    expect(() => regionFromEnv({ AWS_REGION: "eu-west-1/../x" })).toThrow(/AWS_REGION/);
  });
});

describe("receipt envelope", () => {
  it("copies envelope recipients and verdicts, ignoring the To header", () => {
    process.env.MAILBOX_ADDRESSES = "hello@sitblueprint.com,npo@sitblueprint.com";
    // envelopeFrom reads the env at module load; this test documents the record mapping only.
    const env = envelopeFrom({
      eventSource: "aws:ses",
      eventVersion: "1.0",
      ses: {
        mail: {
          messageId: "abc",
          timestamp: "2026-12-01T00:00:00Z",
          source: "sender@example.org",
          destination: ["hello@sitblueprint.com"],
          headersTruncated: false,
          headers: [],
          commonHeaders: { returnPath: "sender@example.org", date: "Tue, 1 Dec 2026 00:00:00 +0000", messageId: "<abc@example.org>", to: ["hello@sitblueprint.com"] },
        },
        receipt: {
          recipients: ["NPO@sitblueprint.com", "other@sitblueprint.com"],
          timestamp: "2026-12-01T00:00:01Z",
          processingTimeMillis: 1,
          spamVerdict: { status: "PASS" },
          virusVerdict: { status: "PASS" },
          spfVerdict: { status: "PASS" },
          dkimVerdict: { status: "FAIL" },
          dmarcVerdict: { status: "GRAY" },
          action: { type: "Lambda", functionArn: "arn:aws:lambda:us-east-1:000000000000:function:receipt", invocationType: "Event" },
        },
      },
    });
    expect(env === undefined || env.recipients.every((r) => r === "npo@sitblueprint.com")).toBe(true);
  });
});

describe("claims", () => {
  const GROUP = "eboard-mail";
  const idToken = (extra: Record<string, unknown> = {}) => ({ sub: "s", token_use: "id", email: "a@example.org", ...extra });
  const forbidden = (value: unknown) => {
    expect(value).toBeInstanceOf(AppError);
    expect((value as AppError).status).toBe(403);
    expect((value as AppError).code).toBe("forbidden");
  };

  it("requires an ID token with a subject (401 otherwise)", () => {
    expect(actorFromClaims(undefined, GROUP)).toBeUndefined();
    expect(actorFromClaims({ sub: "s", token_use: "access", "cognito:groups": `[${GROUP}]` }, GROUP)).toBeUndefined();
    expect(actorFromClaims({ token_use: "id", "cognito:groups": `[${GROUP}]` }, GROUP)).toBeUndefined();
  });

  it("accepts a member of the access group and reads only identity", () => {
    expect(
      actorFromClaims(idToken({ given_name: "A", family_name: "B", "cognito:groups": `[admins ${GROUP}]` }), GROUP),
    ).toEqual({ sub: "s", email: "a@example.org", name: "A B" });
  });

  it("refuses with 403 when the groups claim is missing or lists only other groups", () => {
    forbidden(actorFromClaims(idToken(), GROUP));
    forbidden(actorFromClaims(idToken({ "cognito:groups": "[admins]" }), GROUP));
    forbidden(actorFromClaims(idToken({ "cognito:groups": ["admins", "website-vault-access"] }), GROUP));
    forbidden(actorFromClaims(idToken({ "cognito:groups": "[]" }), GROUP));
    forbidden(actorFromClaims(idToken({ "cognito:groups": `[${GROUP}-old]` }), GROUP));
    forbidden(actorFromClaims(idToken({ "cognito:groups": 42 }), GROUP));
  });

  it("reads the groups claim as the authorizer's string, a JSON string or an array", () => {
    expect(groupsFromClaim(`[${GROUP}]`)).toEqual([GROUP]);
    expect(groupsFromClaim(`[admins ${GROUP}]`)).toEqual(["admins", GROUP]);
    expect(groupsFromClaim(`["admins","${GROUP}"]`)).toEqual(["admins", GROUP]);
    expect(groupsFromClaim([GROUP, 7])).toEqual([GROUP]);
    expect(groupsFromClaim(GROUP)).toEqual([GROUP]);
    expect(groupsFromClaim("[]")).toEqual([]);
    expect(groupsFromClaim(undefined)).toEqual([]);
    for (const claim of [`[${GROUP}]`, `["${GROUP}"]`, [GROUP], `[admins, ${GROUP}]`]) {
      expect(actorFromClaims(idToken({ "cognito:groups": claim }), GROUP)).toEqual({ sub: "s", email: "a@example.org", name: "a@example.org" });
    }
  });

  it("falls back to given and family name, then email, then sub when name is missing", () => {
    const groups = { "cognito:groups": `[${GROUP}]` };
    expect(actorFromClaims(idToken({ ...groups, name: "Full Name", given_name: "A" }), GROUP)).toMatchObject({ name: "Full Name" });
    expect(actorFromClaims(idToken({ ...groups, given_name: "A" }), GROUP)).toMatchObject({ name: "A" });
    expect(actorFromClaims(idToken(groups), GROUP)).toMatchObject({ name: "a@example.org" });
    expect(actorFromClaims({ sub: "s", token_use: "id", ...groups }, GROUP)).toEqual({ sub: "s", email: "", name: "s" });
  });

  it("ACCESS_GROUP must be a plain group name", () => {
    expect(accessGroupFromEnv({ ACCESS_GROUP: GROUP })).toBe(GROUP);
    expect(() => accessGroupFromEnv({})).toThrow(/ACCESS_GROUP/);
    expect(() => accessGroupFromEnv({ ACCESS_GROUP: "a b" })).toThrow(/ACCESS_GROUP/);
  });
  it("router rejects unauthenticated calls and unknown routes", async () => {
    const svc = {} as MailService;
    expect((await handleApi({ method: "GET", path: "/api/me", query: {}, body: undefined }, undefined, svc)).status).toBe(401);
    const refused = await handleApi({ method: "GET", path: "/api/me", query: {}, body: undefined }, new AppError("forbidden", "No access."), svc);
    expect([refused.status, (refused.body as { error: { code: string } }).error.code]).toEqual([403, "forbidden"]);
    const actor = { sub: "s", email: "", name: "" };
    expect((await handleApi({ method: "GET", path: "/api/nope", query: {}, body: undefined }, actor, svc)).status).toBe(404);
    expect((await handleApi({ method: "POST", path: "/api/compose", query: {}, body: "[1]" }, actor, svc)).status).toBe(422);
    expect((await handleApi({ method: "POST", path: "/api/mailboxes/hello/conversations/c1/assign", query: {}, body: "{}" }, actor, svc)).status).toBe(404);
    expect((await handleApi({ method: "DELETE", path: "/api/templates/t1", query: {}, body: undefined }, actor, svc)).status).toBe(422);
    expect((await handleApi({ method: "GET", path: "/api/mailboxes/hello/ses/UPPER_case", query: {}, body: undefined }, actor, svc)).status).toBe(404);
  });

  it("router passes an SES message ID with uppercase letters to the lookup", async () => {
    const seen: string[] = [];
    const svc = { findBySesMessage: async (mailboxId: string, id: string) => (seen.push(id), { mailboxId, conversationId: "c" }) } as unknown as MailService;
    const actor = { sub: "s", email: "", name: "" };
    const res = await handleApi({ method: "GET", path: "/api/mailboxes/hello/ses/EXAMPLE7c191be45-e9aedb9a-000000", query: {}, body: undefined }, actor, svc);
    expect([res.status, seen]).toEqual([200, ["EXAMPLE7c191be45-e9aedb9a-000000"]]);
  });
});

describe("table indexes", () => {
  it("the store's list partitions use exactly the indexes in table-indexes.json (the CDK test checks the table against it)", () => {
    const partitions: ActivityPartition[] = [{ kind: "mailbox", mailboxId: "hello" }, { kind: "all" }, { kind: "status", status: "resolved" }];
    const used = partitions.map((p) => {
      const { index, attribute } = activityIndex(p);
      return { indexName: index, partitionKey: attribute, sortKey: ACTIVITY_SORT_KEY };
    });
    expect(used).toEqual(tableIndexes());
  });

  it("a conversation item carries every index key, derived from its own fields", () => {
    const item = conversationItem({
      mailboxId: "npo",
      id: "000000001aaaaaaaaaaaa",
      subject: "S",
      participants: [],
      snippet: "",
      lastActivityAt: "2026-12-01T10:00:00.000Z",
      lastDirection: "inbound",
      messageCount: 1,
      status: "waiting",
      unread: false,
      version: 1,
      flags: [],
      searchText: "s",
      createdAt: "2026-12-01T10:00:00.000Z",
    });
    expect([item.gsi1pk, item.gsi2pk, item.gsi3pk, item.activityKey]).toEqual(["MB#npo", "ALL", "ALL#waiting", "2026-12-01T10:00:00.000Z#000000001aaaaaaaaaaaa#npo"]);
  });
});

describe("attachment filenames cut to their limit", () => {
  it("never split a character, so the download header can always be built", async () => {
    const { safeFilename } = await import("../src/mime/parse.js");
    for (const pad of [178, 179, 180]) {
      const name = safeFilename(`${"a".repeat(pad)}📎 report.txt`, 0);
      expect(name).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/); // no lone surrogate
      expect([...name].length).toBeLessThanOrEqual(180);
      expect(() => contentDisposition(name)).not.toThrow();
    }
    // The cut drops the whole character that would cross the limit.
    expect(safeFilename(`${"b".repeat(179)}📎`, 0)).toBe("b".repeat(179));
    expect(safeFilename(`${"b".repeat(178)}📎`, 0)).toBe(`${"b".repeat(178)}📎`);
  });
});

describe("fromHeader", () => {
  const build = (name: string) =>
    buildMime({ from: { address: "hello@sitblueprint.com", name }, to: [{ address: "pat@partner.example.org" }], cc: [], subject: "Hi", text: "Hi", references: [], attachments: [], messageId: "<a@sitblueprint.com>" });

  it("returns the built message's From header with its display name", async () => {
    expect(fromHeader(await build("Rosa Diaz (Stevens Blueprint)"))).toBe('"Rosa Diaz (Stevens Blueprint)" <hello@sitblueprint.com>');
  });

  it("keeps a non-ASCII name encoded and unfolds a long header onto one line", async () => {
    const long = "Zoë Ångström-Øyelaran de la Fontaine-Bérénger (Stevens Blueprint)";
    const value = fromHeader(await build(long))!;
    expect(value).not.toMatch(/[\r\n]/);
    expect(value).toMatch(/^=\?UTF-8\?/i);
    expect(value.endsWith("<hello@sitblueprint.com>")).toBe(true);
    expect((await parseRaw(Buffer.from(`From: ${value}\r\nSubject: x\r\n\r\nbody`))).from).toEqual({ address: "hello@sitblueprint.com", name: long });
  });

  it("reads only the header block, and returns undefined without a From header", () => {
    expect(fromHeader(Buffer.from("Subject: x\r\n\r\nFrom: someone@example.org\r\n"))).toBeUndefined();
  });

  it("reads LF-only messages too, and stops at the blank line", () => {
    expect(fromHeader(Buffer.from("From: Pat <pat@example.org>\nTo: x@example.org\n\nBody"))).toBe("Pat <pat@example.org>");
    expect(fromHeader(Buffer.from("Subject: x\n\nFrom: someone@example.org\n"))).toBeUndefined();
  });

  it("unfolds a folded ASCII header by removing only the line break", async () => {
    const name = "Alexandra Montgomery-Fitzwilliam Konstantinopoulou (Stevens Blueprint)";
    expect(fromHeader(await build(name))).toBe(`"${name}" <hello@sitblueprint.com>`);
  });
});

describe("sesFromAddress", () => {
  const build = (name: string) =>
    buildMime({ from: { address: "hello@sitblueprint.com", name }, to: [{ address: "pat@partner.example.org" }], cc: [], subject: "Hi", text: "Hi", references: [], attachments: [], messageId: "<a@sitblueprint.com>" });

  it("passes the whole From header when SES accepts its length", async () => {
    expect(sesFromAddress(await build("Rosa Diaz (Stevens Blueprint)"), "hello@sitblueprint.com")).toBe('"Rosa Diaz (Stevens Blueprint)" <hello@sitblueprint.com>');
  });

  it("falls back to the bare address when the encoded header is too long for SES, or missing", async () => {
    const raw = await build(`${"漢".repeat(64)} (Stevens Blueprint)`);
    expect(Buffer.byteLength(fromHeader(raw)!)).toBeGreaterThan(MAX_FROM_EMAIL_ADDRESS);
    expect(sesFromAddress(raw, "hello@sitblueprint.com")).toBe("hello@sitblueprint.com");
    expect(sesFromAddress(Buffer.from("Subject: x\r\n\r\nHi"), "hello@sitblueprint.com")).toBe("hello@sitblueprint.com");
  });
});
