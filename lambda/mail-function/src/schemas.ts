/**
 * Runtime schemas for everything that enters the mail functions: HTTP bodies and queries (router.ts),
 * the ingest queue message and the SES event (handlers). They check shape and format only; limits that
 * are product rules (recipient count, body and attachment sizes, quotas) stay in service.ts.
 * Messages are written for people: the API returns the first one as a 422 `invalid` error.
 */
import { z } from "zod";
import type { Address } from "./api-types.js";
import { invalid } from "./errors.js";
import { ID_PATTERN, REQUEST_KEY_PATTERN, SES_MESSAGE_ID } from "./ids.js";
import { charCount, PHOTO_ID, PHOTO_MAX_BYTES, PHOTO_TYPES, plainLine } from "./photos.js";

/** Parses boundary input, or throws 422 `invalid` with the first problem's message. */
export function parseInput<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  // Every field below sets its own message; this only covers a shape no field anticipated.
  throw invalid(issue?.message && !issue.message.startsWith("Invalid input") ? issue.message : `${issue?.path.join(".") || "The request"} isn't valid.`);
}

/** Where a parse failed, without the values (safe to log). */
export function issuePaths(error: z.ZodError): string[] {
  return error.issues.map((i) => i.path.join(".") || "(root)");
}

// ---- sending ---------------------------------------------------------------------------------

const EMAIL = /^[^\s@<>()",;:\\[\]]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** One recipient. The address is trimmed and lowercased; a name with a line break is dropped, a long one cut. */
const recipient = (field: "To" | "Cc") =>
  z
    .object({ address: z.unknown().optional(), name: z.unknown().optional() }, `Invalid ${field} address: (empty)`)
    .transform((a, ctx): Address => {
      const address = typeof a.address === "string" ? a.address.trim().toLowerCase() : "";
      if (!EMAIL.test(address) || address.length > 254) {
        ctx.addIssue({ code: "custom", message: `Invalid ${field} address: ${address.slice(0, 254) || "(empty)"}` });
        return z.NEVER;
      }
      return typeof a.name === "string" && a.name && !/[\r\n]/.test(a.name) ? { address, name: a.name.slice(0, 100) } : { address };
    });

const outgoingAttachment = z.object(
  {
    filename: z.string("Attachment file names must be text.").optional(),
    // Kept from the original contract: a missing or malformed type is sent as application/octet-stream.
    contentType: z
      .string("Attachment types must be text.")
      .optional()
      .transform((t) => (t && /^[\w.+-]+\/[\w.+-]+$/.test(t) ? t : "application/octet-stream")),
    contentBase64: z.string("Attachment content must be base64.").regex(/^[A-Za-z0-9+/]*={0,2}$/, "Attachment content must be base64."),
  },
  "Each attachment must be an object.",
);

export const ReplyRequestSchema = z.object(
  {
    // One UUID is one key whatever its letter case, so a retry cannot claim a second attempt.
    requestKey: z
      .string("requestKey must be a UUID.")
      .regex(REQUEST_KEY_PATTERN, "requestKey must be a UUID.")
      .transform((k) => k.toLowerCase()),
    to: z.array(recipient("To"), "To must be a list.").min(1, "Add at least one recipient."),
    cc: z.array(recipient("Cc"), "Cc must be a list.").optional().default([]),
    html: z.string("The message is empty."),
    quotePrevious: z.boolean("quotePrevious must be true or false.").optional(),
    attachments: z.array(outgoingAttachment, "attachments must be a list.").optional(),
    expectedLatestMessageId: z
      .string("expectedLatestMessageId must be the id of a message in this conversation.")
      .regex(ID_PATTERN, "expectedLatestMessageId must be the id of a message in this conversation.")
      .optional(),
  },
  "The body must be a JSON object.",
);
export type ReplyInput = z.output<typeof ReplyRequestSchema>;

const SUBJECT_RULE = "Subject is required (one line, up to 300 characters).";
export const ComposeRequestSchema = ReplyRequestSchema.extend({
  mailboxId: z.string("Choose the mailbox to send from."),
  subject: z
    .string(SUBJECT_RULE)
    .trim()
    .min(1, SUBJECT_RULE)
    .max(300, SUBJECT_RULE)
    .refine((s) => !/[\r\n]/.test(s), SUBJECT_RULE),
});
export type ComposeInput = z.output<typeof ComposeRequestSchema>;

// ---- conversation state ----------------------------------------------------------------------

const expectedVersion = (message: string) => z.number(message).int(message).min(1, message);

export const StatusRequestSchema = z.object(
  {
    expectedVersion: expectedVersion("expectedVersion is required"),
    status: z.enum(["needs_response", "waiting", "resolved"], "Unknown status"),
  },
  "The body must be a JSON object.",
);
export type StatusInput = z.output<typeof StatusRequestSchema>;

export const TrashRequestSchema = z.object({ expectedVersion: expectedVersion("expectedVersion is required") }, "The body must be a JSON object.");
export type TrashInput = z.output<typeof TrashRequestSchema>;

// ---- signatures and templates ------------------------------------------------------------------

const snippetFields = (what: "signature" | "template") => ({
  name: z.string(`Give the ${what} a name.`).trim().min(1, `Give the ${what} a name.`),
  html: z.string(`The ${what} is empty.`),
});

export const SignatureInputSchema = z.object(
  { ...snippetFields("signature"), isDefault: z.boolean("isDefault must be true or false.").optional() },
  "The body must be a JSON object.",
);
export type SignatureFields = z.output<typeof SignatureInputSchema>;

const templateSubject = z.string("The subject must be text.").nullable().optional();
export const TemplateCreateSchema = z.object(
  { ...snippetFields("template"), subject: templateSubject },
  "The body must be a JSON object.",
);
export type TemplateFields = z.output<typeof TemplateCreateSchema>;

export const TemplateUpdateSchema = TemplateCreateSchema.extend({ expectedVersion: expectedVersion("expectedVersion is required.") });
export type TemplateUpdate = z.output<typeof TemplateUpdateSchema>;

// ---- profiles and photos ---------------------------------------------------------------------------

export const MAX_ROLE = 60;
const ROLE_RULE = `The role must be 1 to ${MAX_ROLE} characters, such as "VP of Outreach".`;

export const MAX_BOOKING_LINK = 300;
const BOOKING_LINK_RULE = `The booking link must be a full https:// address of up to ${MAX_BOOKING_LINK} characters.`;

/**
 * A link the app puts into mail as the member's booking page: an absolute https URL with a host, no
 * user name or password (which would put a secret into mail), and no spaces, control or invisible
 * formatting characters (which URL parsing would silently drop or hide). Kept as typed, trimmed.
 */
function isBookingLink(value: string): boolean {
  if (charCount(value) > MAX_BOOKING_LINK || !/^https:\/\/[^/]/i.test(value) || /[\s\p{C}]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname !== "" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/** Strict: `name` comes from the sign-in token, so a body that tries to set it is refused, not ignored. */
export const ProfileUpdateSchema = z
  .strictObject(
    {
      role: z
        .string(ROLE_RULE)
        .transform(plainLine)
        .refine((r) => charCount(r) >= 1 && charCount(r) <= MAX_ROLE, ROLE_RULE)
        .nullable()
        .optional(),
      onboarded: z.literal(true, "onboarded can only be true.").optional(),
      bookingLink: z.string(BOOKING_LINK_RULE).trim().refine(isBookingLink, BOOKING_LINK_RULE).nullable().optional(),
    },
    {
      error: (issue) =>
        issue.code === "unrecognized_keys"
          ? `Only role, onboarded and bookingLink can be changed (not ${issue.keys.join(", ")}).`
          : "The body must be a JSON object.",
    },
  )
  .refine((u) => u.role !== undefined || u.onboarded !== undefined || u.bookingLink !== undefined, "Send role, onboarded, bookingLink or more than one of them.");
export type ProfileUpdateInput = z.output<typeof ProfileUpdateSchema>;

const PHOTO_TYPE_RULE = "Photos must be PNG, JPEG or WebP.";
const PHOTO_SIZE_RULE = "Photos can be up to 1 MB.";
export const PhotoUploadRequestSchema = z.object(
  {
    contentType: z.enum(PHOTO_TYPES, PHOTO_TYPE_RULE),
    size: z.number(PHOTO_SIZE_RULE).int(PHOTO_SIZE_RULE).min(1, "The photo is empty.").max(PHOTO_MAX_BYTES, PHOTO_SIZE_RULE),
  },
  "The body must be a JSON object.",
);
export type PhotoUploadInput = z.output<typeof PhotoUploadRequestSchema>;

/** Strict, so a client cannot name an object key: the server rebuilds it from the caller's sub. */
export const PhotoConfirmRequestSchema = z.strictObject(
  { uploadId: z.string("uploadId is required.").regex(PHOTO_ID, "uploadId isn't valid.") },
  { error: (issue) => (issue.code === "unrecognized_keys" ? "Send only uploadId." : "The body must be a JSON object.") },
);

// ---- queries -------------------------------------------------------------------------------------

/** Query string values arrive as strings (API Gateway and the local server alike). */
export const ListConversationsQuerySchema = z.object({
  mailboxId: z
    .string()
    .optional()
    .transform((v) => v || undefined),
  view: z.enum(["all", "unread", "needs_response", "sent", "resolved", "trash"], "Unknown view.").optional().default("all"),
  q: z.string().optional(),
  cursor: z.string().optional(),
  limit: z
    .string()
    .regex(/^\d{1,6}$/, "limit must be an integer.")
    .transform(Number)
    .optional(),
});
export type ListQuery = z.output<typeof ListConversationsQuerySchema>;

export const MessagePageQuerySchema = z.object({
  before: z.string("before is required: the olderMessagesCursor of the conversation or of the previous page.").min(1).max(300, "Invalid cursor"),
});

export const DeleteTemplateQuerySchema = z.object({
  expectedVersion: z.string("expectedVersion is required.").regex(/^[1-9]\d{0,8}$/, "expectedVersion is required.").transform(Number),
});

// ---- events -------------------------------------------------------------------------------------

/** The ingest queue message the receipt function writes (domain.ts `ReceiptEnvelope`). */
export const ReceiptEnvelopeSchema = z.object({
  sesMessageId: z.string().regex(SES_MESSAGE_ID),
  recipients: z.array(z.string().max(320)).max(100),
  timestamp: z.string().max(40),
  verdicts: z.object({
    spam: z.string().optional(),
    virus: z.string().optional(),
    spf: z.string().optional(),
    dkim: z.string().optional(),
    dmarc: z.string().optional(),
  }),
  backfill: z.boolean().optional(),
});

/** The parts of an SES event (EventBridge `detail`) that ses-events reads. Other fields are ignored. */
export const SesEventDetailSchema = z.object({
  eventType: z.string().optional(),
  mail: z
    .object({
      messageId: z.string().max(256).optional(),
      source: z.string().max(1000).optional(),
      headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
      tags: z.record(z.string(), z.array(z.string())).optional(),
    })
    .optional(),
  bounce: z.object({ bounceType: z.string().optional() }).optional(),
});
export type SesEventDetail = z.output<typeof SesEventDetailSchema>;
