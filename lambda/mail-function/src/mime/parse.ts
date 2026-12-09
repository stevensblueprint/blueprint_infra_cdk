import { simpleParser, type AddressObject, type Attachment, type ParsedMail } from "mailparser";
import sanitizeHtml from "sanitize-html";
import type { Address, AttachmentMeta } from "../api-types.js";
import { isAttribution } from "./attributions.js";

export interface ParsedMessage {
  rfcMessageId?: string;
  inReplyTo?: string;
  references: string[];
  from?: Address;
  replyTo: Address[];
  to: Address[];
  cc: Address[];
  subject: string;
  date?: string;
  text: string;
  html?: string;
  remoteContentBlocked: boolean;
  attachments: AttachmentMeta[];
  /** The sender's mail system answered automatically (an out-of-office or vacation reply); see `isAutoReply`. */
  autoReply: boolean;
  /** Header fields that held more than LIMITS allows and were cut (names only, safe to log). */
  cut?: string[];
}

export const MAX_SNIPPET = 200;

/**
 * Limits on what one message's record keeps, so it stays far below DynamoDB's 400 KB item and 2 KB key
 * limits whatever the headers hold. The original message stays whole in the inbound archive; these
 * only bound what is parsed out of it.
 */
export const LIMITS = {
  /** Per address field (To, Cc, Reply-To). */
  addresses: 50,
  address: 320,
  name: 200,
  /** References kept: the first and the most recent ones. */
  references: 50,
  /** RFC 5322's line limit; a Message-ID cannot be folded, so a longer one is malformed and dropped. */
  messageIdBytes: 998,
  attachments: 100,
  contentType: 100,
} as const;

function addresses(value: AddressObject | AddressObject[] | undefined, cut: Set<string>, field: string): Address[] {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  const out: Address[] = [];
  const walk = (entries: AddressObject["value"]) => {
    for (const e of entries) {
      if (e.group) walk(e.group);
      else if (e.address) {
        if (out.length >= LIMITS.addresses || e.address.length > LIMITS.address) {
          cut.add(field);
          continue;
        }
        out.push({ address: e.address.toLowerCase(), ...(e.name ? { name: e.name.slice(0, LIMITS.name) } : {}) });
      }
    }
  };
  for (const v of list) walk(v.value);
  return out;
}

const MESSAGE_ID = /<[^<>\s]+>/g;

/** Message-ID values keep their angle brackets so they compare exactly with header values. Malformed, over-long ones are dropped. */
export function messageIds(value: string | string[] | undefined): string[] {
  if (!value) return [];
  const joined = Array.isArray(value) ? value.join(" ") : value;
  return (joined.match(MESSAGE_ID) ?? []).filter((id) => Buffer.byteLength(id, "utf8") <= LIMITS.messageIdBytes);
}

/** The first reference (the thread's root) and the most recent ones. */
function boundedReferences(refs: string[], cut: Set<string>): string[] {
  if (refs.length <= LIMITS.references) return refs;
  cut.add("references");
  return [refs[0]!, ...refs.slice(-(LIMITS.references - 1))];
}

const REMOTE = /^(https?:)?\/\//i;
/** Data URLs a message may embed as images: raster formats only (no SVG, which can carry script). */
export const RASTER_DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,/i;

/**
 * Inline styles keep only layout and text properties whose values cannot reference anything:
 * no url(), image-set(), CSS escapes or other functions except colours.
 */
const SAFE_STYLE_VALUE = /^(?:[#a-z0-9.,%\s'"!+-]|(?<![a-z-])(?:rgba?|hsla?)\(|\))+$/i;
const STYLE_PROPERTIES = [
  "color", "background-color", "font-family", "font-size", "font-style", "font-weight", "line-height", "letter-spacing",
  "text-align", "text-decoration", "text-transform", "vertical-align", "white-space", "display",
  "width", "height", "max-width", "min-width",
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
  "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "border", "border-top", "border-right", "border-bottom", "border-left", "border-color", "border-style", "border-width",
  "border-collapse", "border-spacing", "border-radius",
];
export const ALLOWED_STYLES = { "*": Object.fromEntries(STYLE_PROPERTIES.map((p) => [p, [SAFE_STYLE_VALUE]])) };
/** Anything in a raw style attribute that could load or hide a reference. */
const RISKY_STYLE = /url|image-set|expression|@import|\\/i;

const QUOTE_CLASS = /(^|\s)(gmail_quote|yahoo_quoted|protonmail_quote)(\s|$)/;
/**
 * Outlook (web, new Outlook and mobile) starts quoted history with this block of From, Sent, To and
 * Subject lines. The earlier message is not inside it but follows it, so it is marked
 * data-quoted="rest": this element and everything after it in the message.
 */
const OUTLOOK_REPLY_HEADER = "divRplyFwdMsg";
/** Elements whose text is never part of the message: sanitize-html's defaults plus the document title. */
const NON_TEXT_TAGS = ["script", "style", "textarea", "option", "xmp", "title"];

/** One raster image file name, such as wordmark-blue@3x.png. */
const OWN_IMAGE_FILE = /^[\w@-]+(?:\.[\w@-]+)*\.(?:png|jpe?g|gif|webp)$/i;

/**
 * Whether `src` is an image file directly inside the `base` folder (https, same origin). `src` must be
 * written exactly as the URL parser would write it, so nothing in it (an encoded or tab-split "..", a
 * backslash) can resolve elsewhere in a browser, and it carries no query or fragment.
 */
function isOwnImageUrl(src: string | undefined, base: string | undefined): boolean {
  if (!src || !base) return false;
  let b: URL;
  let u: URL;
  try {
    b = new URL(base);
    u = new URL(src);
  } catch {
    return false;
  }
  if (b.protocol !== "https:" || !b.pathname.endsWith("/") || u.protocol !== "https:" || u.origin !== b.origin) return false;
  if (u.href !== src || u.username || u.password || u.search || u.hash || !u.pathname.startsWith(b.pathname)) return false;
  return OWN_IMAGE_FILE.test(u.pathname.slice(b.pathname.length));
}

/**
 * `ownImages` is a URL prefix for images this app put in its own sent mail (the signature wordmark).
 * They stay in the display copy and don't count as blocked: the web app's message frame allows
 * images from its own /brand/ folder, so the sender sees the wordmark their recipients see.
 */
export function sanitizeEmailHtml(html: string, { ownImages }: { ownImages?: string } = {}): { html: string; remoteContentBlocked: boolean } {
  let remoteContentBlocked = false;
  const isOwnImage = (src: string | undefined) => isOwnImageUrl(src, ownImages);
  const clean = sanitizeHtml(html, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat(["img", "center", "font", "u", "s", "small", "big"]),
    allowedAttributes: {
      // rel is always ours (set below); target is not needed: the app's frame opens links in a new tab.
      a: ["href", "title", "rel"],
      img: ["src", "alt", "width", "height"],
      td: ["colspan", "rowspan", "align", "valign", "width", "style"],
      th: ["colspan", "rowspan", "align", "valign", "width", "style"],
      table: ["width", "align", "cellpadding", "cellspacing", "border", "style"],
      font: ["color", "size", "face"],
      div: ["data-quoted"],
      blockquote: ["data-quoted"],
      "*": ["style", "dir", "lang"],
    },
    allowedStyles: ALLOWED_STYLES,
    allowedSchemes: ["http", "https", "mailto"],
    // https survives only for this app's own images; the filter below drops every other non-data source.
    allowedSchemesByTag: { img: ownImages ? ["data", "https"] : ["data"] },
    allowProtocolRelative: false,
    disallowedTagsMode: "discard",
    nonTextTags: NON_TEXT_TAGS,
    // Runs after attribute filtering, so sources with other schemes are already gone here.
    exclusiveFilter: (frame) =>
      frame.tag === "img" && !isOwnImage(frame.attribs.src) && !RASTER_DATA_IMAGE.test(frame.attribs.src ?? ""),
    transformTags: {
      img: (tagName, attribs) => {
        if (isOwnImage(attribs.src)) return { tagName, attribs };
        // Only a network load counts as remote content. Inline `cid:` images are dropped from the display
        // too, but they were part of the message: they stay downloadable as inline attachments.
        if (REMOTE.test(attribs.src ?? "")) remoteContentBlocked = true;
        return { tagName, attribs };
      },
      a: (tagName, attribs) => ({ tagName, attribs: { ...attribs, rel: "noopener noreferrer nofollow" } }),
      "*": (tagName, attribs) => {
        // Classes are dropped, so quoted history (Gmail, Yahoo, Proton, Apple Mail) is marked with
        // data-quoted instead; the web app collapses it behind "Show quoted text".
        const quoted = QUOTE_CLASS.test(attribs.class ?? "") || (tagName === "blockquote" && attribs.type === "cite");
        const rest = tagName === "div" && attribs.id === OUTLOOK_REPLY_HEADER;
        const { "data-quoted": _senderSet, ...own } = attribs; // only we set the marker
        const marked = rest ? { ...own, "data-quoted": "rest" } : quoted ? { ...own, "data-quoted": "true" } : own;
        if (marked.style && RISKY_STYLE.test(marked.style)) {
          remoteContentBlocked = true;
          const { style: _dropped, ...rest } = marked;
          return { tagName, attribs: rest };
        }
        return { tagName, attribs: marked };
      },
    },
  });
  return { html: clean, remoteContentBlocked };
}

/**
 * A data-quoted="true" element is renamed to this non-text tag, so `htmlToText` drops it with its
 * content. sanitize-html skips its exclusiveFilter for tags it discards, and all tags are discarded there.
 */
const QUOTED_TAG = "bp-quoted";

/** The text of sanitized HTML that a reader sees before unfolding quoted history. */
function unquotedText(html: string): string {
  const rest = html.search(/<div\b[^>]*\sdata-quoted="rest"/);
  return htmlToText(rest === -1 ? html : html.slice(0, rest), { withoutQuotes: true });
}

const FORWARD_HEADER = /^(?:-{5,}\s*Forwarded message\s*-{5,}|Begin forwarded message:)$/i;
const ORIGINAL_MESSAGE = /^-{2,}\s*Original Message\s*-{2,}$/i;

/**
 * Cuts plain text where quoted or forwarded mail starts: a reply attribution (`isAttribution`,
 * wrapped over up to three lines, as Gmail's plain text does), Outlook's From/Sent header block or
 * its "Original Message" line, a forwarded-message header, or `>` lines that run to the end.
 */
function cutQuotedHistory(text: string): string {
  const lines = text.split(/\r?\n/);
  const isQuoteTail = (from: number) => lines.slice(from).every((l) => !l.trim() || l.trimStart().startsWith(">"));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    let cut = false;
    for (let j = i; !cut && j < Math.min(i + 3, lines.length) && lines[j]!.trim(); j++) cut = isAttribution(lines.slice(i, j + 1));
    cut ||= FORWARD_HEADER.test(line) || ORIGINAL_MESSAGE.test(line);
    cut ||= /^From:\s/.test(line) && lines.slice(i + 1, i + 4).some((l) => /^(Sent|Date):\s/.test(l.trim()));
    cut ||= line.startsWith(">") && isQuoteTail(i);
    if (cut) return lines.slice(0, i).join("\n").replace(/(\s*_{8,}\s*)+$/, "");
  }
  return text;
}

/** Bounds the work an excerpt does on a long message; only its start is shown. */
const EXCERPT_SOURCE_CHARS = 100_000;

/**
 * The text a message's list excerpt is made from: what a reader sees before unfolding quoted
 * history (the HTML part when there is one), without reply attributions or quoted lines. A message
 * with nothing new above its quote or forward (a bare forward) keeps its whole text instead.
 */
export function excerptOf(text: string, html?: string): string {
  const plain = text.slice(0, EXCERPT_SOURCE_CHARS);
  const cells = (h: string) => h.slice(0, EXCERPT_SOURCE_CHARS).replace(/<\/t[dh]>/gi, "$& ");
  const fresh = cutQuotedHistory(html ? unquotedText(cells(html)) : plain).trim();
  if (fresh) return fresh;
  return (html && htmlToText(cells(html))) || plain;
}

/** `withoutQuotes` drops data-quoted="true" elements and their content. */
export function htmlToText(html: string, { withoutQuotes = false } = {}): string {
  // Block ends get a blank line (paragraph break); line-level ends get a single newline.
  const marked = html
    .replace(/<(\/p|\/h\d|\/ul|\/ol|\/blockquote|\/table|\/pre|hr)\b[^>]*>/gi, "$&\n\n")
    .replace(/<(br|\/div|\/tr|\/li)\b[^>]*>/gi, "$&\n");
  return sanitizeHtml(marked, {
    allowedTags: [],
    allowedAttributes: {},
    ...(withoutQuotes && {
      nonTextTags: [...NON_TEXT_TAGS, QUOTED_TAG],
      transformTags: { "*": (tagName, attribs) => ({ tagName: attribs["data-quoted"] === "true" ? QUOTED_TAG : tagName, attribs }) },
    }),
  })
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function snippetOf(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_SNIPPET ? `${flat.slice(0, MAX_SNIPPET - 1)}…` : flat;
}

const isCalendar = (a: Attachment) => /^(text\/calendar|application\/ics)\b/i.test(a.contentType) || /\.ics$/i.test(a.filename ?? "");

/**
 * Calendar parts that repeat another one byte for byte. Calendar platforms send an invitation's event
 * twice: as the text/calendar alternative and as an identical invite.ics attachment. Of each set of
 * identical parts the first one the sender named is kept (else the first), so one .ics is listed.
 */
function repeatedCalendarParts(list: Attachment[]): Set<number> {
  const repeated = new Set<number>();
  const calendar = list.map((a, i) => ({ a, i })).filter(({ a }) => isCalendar(a));
  for (const { a, i } of calendar) {
    if (repeated.has(i)) continue;
    const same = calendar.filter((o) => o.a.content.equals(a.content));
    const keep = same.find((o) => o.a.filename) ?? same[0]!;
    for (const o of same) if (o.i !== keep.i) repeated.add(o.i);
  }
  return repeated;
}

/**
 * Metadata of the first LIMITS.attachments attachments, less repeated calendar parts. Each keeps its
 * index in parse order, as `extractAttachment` reads them, so a hidden part leaves a gap.
 */
function attachmentMeta(all: Attachment[]): AttachmentMeta[] {
  const list = all.slice(0, LIMITS.attachments);
  const repeated = repeatedCalendarParts(list);
  return list.flatMap((a, index) =>
    repeated.has(index)
      ? []
      : [
          {
            index,
            // A calendar part usually has no name; it still downloads as a file calendars open.
            filename: safeFilename(a.filename ?? (/^text\/calendar\b/i.test(a.contentType) ? `attachment-${index + 1}.ics` : undefined), index),
            contentType: (a.contentType || "application/octet-stream").slice(0, LIMITS.contentType),
            size: a.size ?? a.content.length,
            inline: a.contentDisposition === "inline" || Boolean(a.related),
          },
        ],
  );
}

const MAX_FILENAME = 180;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * A filename safe to store and to put in a download header: control characters and path separators
 * become "_", malformed UTF-16 becomes U+FFFD, and it is cut to MAX_FILENAME UTF-16 units without
 * splitting a character (a cut through a surrogate pair drops the whole character).
 */
export function safeFilename(name: string | undefined, index: number): string {
  let cleaned = (name ?? "").replace(/[\u0000-\u001f\u007f/\\]/g, "_").replace(LONE_SURROGATE, "\uFFFD").trim();
  if (cleaned.length > MAX_FILENAME) {
    cleaned = cleaned.slice(0, MAX_FILENAME);
    if (/[\uD800-\uDBFF]$/.test(cleaned)) cleaned = cleaned.slice(0, -1);
    cleaned = cleaned.trim();
  }
  return cleaned || `attachment-${index + 1}`;
}

/** A header's values as plain lowercase text, its comments removed (RFC 5322 allows them in these fields). */
function headerValues(headers: ParsedMail["headers"], name: string): string[] {
  const value = headers.get(name);
  const list = value === undefined ? [] : Array.isArray(value) ? value : [value];
  return list.filter((v): v is string => typeof v === "string").map((v) => v.replace(/\([^)]*\)/g, " ").trim().toLowerCase());
}

/**
 * Whether the message is an automatic reply to someone's mail (out of office, vacation): RFC 3834's
 * `Auto-Submitted: auto-replied` (with or without parameters), or the common non-standard markers
 * `X-Autoreply`, `X-Autorespond` (any value but no, false or 0) and `Precedence: auto_reply`.
 * `Auto-Submitted: no`, `auto-generated` (form and calendar notices) and `auto-notified` are not
 * replies. The subject is never read.
 */
export function isAutoReply(headers: ParsedMail["headers"]): boolean {
  const flag = (v: string) => v !== "" && !/^(no|false|0)$/.test(v);
  return (
    headerValues(headers, "auto-submitted").some((v) => v.split(";")[0]!.trim() === "auto-replied") ||
    headerValues(headers, "x-autoreply").some(flag) ||
    headerValues(headers, "x-autorespond").some(flag) ||
    headerValues(headers, "precedence").includes("auto_reply")
  );
}

export async function parseRaw(raw: Buffer): Promise<ParsedMessage> {
  const mail: ParsedMail = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
  const sanitized = typeof mail.html === "string" && mail.html.length > 0 ? sanitizeEmailHtml(mail.html) : undefined;
  const text = mail.text?.trim() ? mail.text : sanitized ? htmlToText(sanitized.html) : "";
  const cut = new Set<string>();
  const from = addresses(mail.from, cut, "from")[0];
  if (mail.attachments.length > LIMITS.attachments) cut.add("attachments");
  const parsed: ParsedMessage = {
    rfcMessageId: messageIds(mail.messageId)[0],
    inReplyTo: messageIds(mail.inReplyTo)[0],
    references: boundedReferences(messageIds(mail.references), cut),
    from,
    replyTo: addresses(mail.replyTo, cut, "replyTo"),
    to: addresses(mail.to, cut, "to"),
    cc: addresses(mail.cc, cut, "cc"),
    subject: (mail.subject ?? "").slice(0, 998),
    date: mail.date && !Number.isNaN(mail.date.getTime()) ? mail.date.toISOString() : undefined,
    text,
    html: sanitized?.html,
    remoteContentBlocked: sanitized?.remoteContentBlocked ?? false,
    attachments: attachmentMeta(mail.attachments),
    autoReply: isAutoReply(mail.headers),
  };
  return cut.size ? { ...parsed, cut: [...cut] } : parsed;
}

/** Every attachment's metadata, indexed in parse order: the order `extractAttachment` reads them in. */
export async function listAttachments(raw: Buffer): Promise<AttachmentMeta[]> {
  const mail = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
  return attachmentMeta(mail.attachments);
}

/** Returns one listed attachment's bytes by its index in parse order; undefined for an index not listed. */
export async function extractAttachment(raw: Buffer, index: number): Promise<{ meta: AttachmentMeta; content: Buffer } | undefined> {
  const mail = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
  const meta = attachmentMeta(mail.attachments).find((m) => m.index === index);
  const att = mail.attachments[index];
  return meta && att ? { meta, content: att.content } : undefined;
}
