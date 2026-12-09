import { z } from "zod";
import {
  DEFAULT_MAIL_ACCESS_GROUP,
  DEFAULT_MAIL_SENDER_ORGANIZATION,
  MAIL_INBOUND_STATUSES,
  MAIL_PROVIDERS,
  MailConfig,
  validateMailConfig,
} from "../lib/constructs/mail-construct";

/** Every variable Blueprint Mail reads. Any other `MAIL_*` name is rejected as a likely typo. */
export const MAIL_ENV_KEYS = [
  "MAIL_MAILBOXES",
  "MAIL_WEB_BASE_URL",
  "MAIL_ALLOWED_ORIGINS",
  "MAIL_ACCESS_GROUP",
  "MAIL_SENDER_ORGANIZATION",
  "MAIL_CALLBACK_URLS",
  "MAIL_LOGOUT_URLS",
  "MAIL_ALERT_EMAIL",
  "MAIL_INBOUND_KMS_KEY_ARN",
  "MAIL_SEND_QUOTA_PER_USER_HOUR",
  "MAIL_SEND_QUOTA_GLOBAL_DAY",
] as const;
type MailEnvKey = (typeof MAIL_ENV_KEYS)[number];

const REQUIRED_WITH_MAILBOXES: MailEnvKey[] = [
  "MAIL_WEB_BASE_URL",
  "MAIL_CALLBACK_URLS",
  "MAIL_LOGOUT_URLS",
];

const MailboxSchema = z
  .object({
    id: z.string(),
    provider: z.enum(MAIL_PROVIDERS),
    address: z.string(),
    displayName: z.string(),
    statusDetail: z.string().optional(),
    inboundStatus: z
      .enum(MAIL_INBOUND_STATUSES, { error: `must be one of ${MAIL_INBOUND_STATUSES.join(", ")}` })
      .optional(),
  })
  .strict();

export type MailEnvResult =
  | { ok: true; value: MailConfig | undefined }
  | { ok: false; errors: string[] };

export interface MailEnvContext {
  readonly domainName: string;
  /** Recipients of the existing receipt rule; undefined when EMAIL_DISCORD_MAPPINGS is not set */
  readonly emailDiscordRecipients?: string[];
}

function csv(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function quota(name: MailEnvKey, value: string | undefined, fallback: number, errors: string[]): number {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d{0,5}$/.test(value)) {
    errors.push(`${name} must be a positive integer, got "${value}"`);
    return Number.NaN;
  }
  return Number(value);
}

/**
 * Parses the `MAIL_*` variables. Returns `{ ok: true, value: undefined }` when
 * Blueprint Mail is not configured at all. Anything partially or wrongly
 * configured is an error; nothing falls back silently.
 */
export function parseMailEnv(
  env: Record<string, string | undefined>,
  context: MailEnvContext,
): MailEnvResult {
  const errors: string[] = [];
  const known = new Set<string>(MAIL_ENV_KEYS);
  const present = Object.keys(env).filter((k) => k.startsWith("MAIL_") && env[k] !== undefined);

  for (const key of present) {
    if (!known.has(key)) errors.push(`${key} is not a Blueprint Mail setting (expected one of ${MAIL_ENV_KEYS.join(", ")})`);
    else if (env[key]!.trim() === "") errors.push(`${key} is set but empty; remove it or give it a value`);
  }
  if (env.MAIL_MAILBOXES === undefined) {
    if (present.length > 0) {
      errors.push(`MAIL_MAILBOXES is required when other MAIL_* settings are present (${present.join(", ")})`);
    }
    return errors.length > 0 ? { ok: false, errors } : { ok: true, value: undefined };
  }
  if (errors.length > 0) return { ok: false, errors };

  const get = (key: MailEnvKey): string | undefined => env[key]?.trim();
  for (const key of REQUIRED_WITH_MAILBOXES) {
    if (get(key) === undefined) errors.push(`${key} is required when MAIL_MAILBOXES is set`);
  }
  if (context.emailDiscordRecipients === undefined) {
    errors.push("MAIL_MAILBOXES requires EMAIL_DISCORD_MAPPINGS: Blueprint Mail is part of blueprint-email-stack and reads the mail stored by its receipt rule");
  }

  let rawMailboxes: unknown;
  try {
    rawMailboxes = JSON.parse(get("MAIL_MAILBOXES")!);
  } catch {
    errors.push("MAIL_MAILBOXES must be valid JSON");
  }
  const mailboxes = z.array(MailboxSchema).safeParse(rawMailboxes);
  if (rawMailboxes !== undefined && !mailboxes.success) {
    for (const issue of mailboxes.error.issues) {
      errors.push(`MAIL_MAILBOXES${issue.path.map((p) => `[${JSON.stringify(p)}]`).join("")}: ${issue.message}`);
    }
  }
  const perUserHour = quota("MAIL_SEND_QUOTA_PER_USER_HOUR", get("MAIL_SEND_QUOTA_PER_USER_HOUR"), 30, errors);
  const globalDay = quota("MAIL_SEND_QUOTA_GLOBAL_DAY", get("MAIL_SEND_QUOTA_GLOBAL_DAY"), 300, errors);
  if (errors.length > 0 || !mailboxes.success) return { ok: false, errors };

  const config: MailConfig = {
    mailboxes: mailboxes.data,
    webBaseUrl: get("MAIL_WEB_BASE_URL")!,
    // Optional: without it the HTTP API has no CORS configuration.
    allowedOrigins: csv(get("MAIL_ALLOWED_ORIGINS") ?? ""),
    accessGroup: get("MAIL_ACCESS_GROUP") ?? DEFAULT_MAIL_ACCESS_GROUP,
    senderOrganization: get("MAIL_SENDER_ORGANIZATION") ?? DEFAULT_MAIL_SENDER_ORGANIZATION,
    callbackUrls: csv(get("MAIL_CALLBACK_URLS")!),
    logoutUrls: csv(get("MAIL_LOGOUT_URLS")!),
    alertEmail: get("MAIL_ALERT_EMAIL"),
    inboundKmsKeyArn: get("MAIL_INBOUND_KMS_KEY_ARN"),
    sendQuotaPerUserHour: perUserHour,
    sendQuotaGlobalDay: globalDay,
  };
  const invalid = validateMailConfig(config, {
    domainName: context.domainName,
    afterRuleRecipients: context.emailDiscordRecipients!,
  });
  return invalid.length > 0 ? { ok: false, errors: invalid } : { ok: true, value: config };
}
