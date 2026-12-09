import { z } from "zod";
import { DEFAULT_SENDER_ORGANIZATION, SENDER_NAME_UNSAFE } from "./sender.js";

/** Allowed values of a mailbox's `inboundStatus`. Must match MAIL_INBOUND_STATUSES in lib/constructs/mail-construct.ts. */
export const INBOUND_STATUSES = ["needs_response", "resolved"] as const;

/** Every member of the Mail access group can use every mailbox; there are no per-mailbox groups. */
const MailboxSchema = z
  .object({
    /** For SES mailboxes this is the address's local part (hello, npo, ...); Discord links rely on it. */
    id: z.string().regex(/^[a-z0-9-]{1,32}$/),
    provider: z.enum(["ses", "gmail", "graph"]),
    address: z.email().transform((a) => a.toLowerCase()),
    displayName: z.string().min(1).max(80),
    /** Shown for non-SES mailboxes until their provider connection exists. */
    statusDetail: z.string().max(200).optional(),
    /**
     * Status of a conversation that inbound mail starts. `resolved` is for mailboxes nobody answers
     * (design@ only receives sign-in codes): their new mail is unread but stays out of Needs response,
     * and inbound mail on an existing conversation keeps its status.
     */
    inboundStatus: z
      .enum(INBOUND_STATUSES, { error: `inboundStatus must be one of ${INBOUND_STATUSES.map((s) => `"${s}"`).join(", ")}` })
      .default("needs_response"),
  })
  .strict()
  .superRefine((m, ctx) => {
    if (m.provider === "ses" && m.address.split("@")[0] !== m.id) {
      ctx.addIssue({ code: "custom", message: `${m.id}: an SES mailbox id must equal its address's local part` });
    }
  });

export type MailboxConfig = z.infer<typeof MailboxSchema>;

export function parseMailboxes(json: string): MailboxConfig[] {
  const parsed = z.array(MailboxSchema).min(1).parse(JSON.parse(json));
  const ids = new Set<string>();
  const addresses = new Set<string>();
  for (const m of parsed) {
    if (ids.has(m.id)) throw new Error(`Duplicate mailbox id ${m.id}`);
    if (addresses.has(m.address)) throw new Error(`Duplicate mailbox address ${m.address}`);
    ids.add(m.id);
    addresses.add(m.address);
  }
  return parsed;
}

const positiveInt = (fallback: number) =>
  z
    .string()
    .regex(/^[1-9]\d{0,6}$/)
    .transform(Number)
    .optional()
    .transform((v) => v ?? fallback);

const EnvSchema = z.object({
  TABLE_NAME: z.string().min(1),
  APP_BUCKET: z.string().min(1),
  INBOUND_BUCKET: z.string().min(1),
  INBOUND_PREFIX: z.string().default("emails/"),
  MAILBOXES_JSON: z.string().min(2),
  SES_CONFIGURATION_SET: z.string().min(1).optional(),
  WEB_BASE_URL: z.url().refine((u) => !u.endsWith("/"), "WEB_BASE_URL must not end with /"),
  SEND_QUOTA_PER_USER_HOUR: positiveInt(30),
  SEND_QUOTA_GLOBAL_DAY: positiveInt(300),
  /** The name after the member's in the From header of sent mail; only the api function sends. */
  SENDER_ORGANIZATION: z
    .string()
    .min(1)
    .max(64)
    .refine((v) => !SENDER_NAME_UNSAFE.test(v) && v === v.trim(), "SENDER_ORGANIZATION has characters a From name cannot carry")
    .default(DEFAULT_SENDER_ORGANIZATION),
});

export interface AppConfig {
  tableName: string;
  appBucket: string;
  inboundBucket: string;
  inboundPrefix: string;
  mailboxes: MailboxConfig[];
  sesConfigurationSet?: string;
  webBaseUrl: string;
  quota: { perUserHour: number; globalDay: number };
  /** e.g. "Stevens Blueprint": sent mail is From "<member> (<organisation>)" <mailbox address>. */
  senderOrganization: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const e = EnvSchema.parse(env);
  return {
    tableName: e.TABLE_NAME,
    appBucket: e.APP_BUCKET,
    inboundBucket: e.INBOUND_BUCKET,
    inboundPrefix: e.INBOUND_PREFIX,
    mailboxes: parseMailboxes(e.MAILBOXES_JSON),
    sesConfigurationSet: e.SES_CONFIGURATION_SET,
    webBaseUrl: e.WEB_BASE_URL,
    quota: { perUserHour: e.SEND_QUOTA_PER_USER_HOUR, globalDay: e.SEND_QUOTA_GLOBAL_DAY },
    senderOrganization: e.SENDER_ORGANIZATION,
  };
}
