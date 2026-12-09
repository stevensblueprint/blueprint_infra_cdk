import * as fs from "fs";
import * as path from "path";
import { MailEnvContext, parseMailEnv } from "../bin/mail-config";
import { MAIL_INBOUND_STATUSES, SENDER_ORGANIZATION_UNSAFE } from "../lib/constructs/mail-construct";

const DOMAIN = "example.org";
const CONTEXT: MailEnvContext = {
  domainName: DOMAIN,
  emailDiscordRecipients: [`hello@${DOMAIN}`, `design@${DOMAIN}`],
};

const mailbox = (overrides: Record<string, unknown> = {}) => ({
  id: "hello",
  provider: "ses",
  address: `hello@${DOMAIN}`,
  displayName: "Example Hello",
  ...overrides,
});

const validEnv = (overrides: Record<string, string | undefined> = {}) => ({
  MAIL_MAILBOXES: JSON.stringify([
    mailbox(),
    mailbox({ id: "design", address: `design@${DOMAIN}` }),
    mailbox({ id: "gmail", provider: "gmail", address: "example@gmail.example.org" }),
  ]),
  MAIL_WEB_BASE_URL: `https://mail.${DOMAIN}`,
  MAIL_ALLOWED_ORIGINS: `https://mail.${DOMAIN}, http://localhost:5178`,
  MAIL_CALLBACK_URLS: `https://mail.${DOMAIN}/callback,http://localhost:5178/callback`,
  MAIL_LOGOUT_URLS: `https://mail.${DOMAIN}/logout,http://localhost:5178/logout`,
  ...overrides,
});

function errorsFor(env: Record<string, string | undefined>, context = CONTEXT): string[] {
  const result = parseMailEnv(env, context);
  if (result.ok) throw new Error("expected configuration to be rejected");
  return result.errors;
}

describe("parseMailEnv", () => {
  test("no MAIL_* settings: mail disabled", () => {
    expect(parseMailEnv({ DOMAIN_NAME: DOMAIN }, CONTEXT)).toEqual({ ok: true, value: undefined });
  });

  test("valid settings parse with default quotas", () => {
    const env = validEnv();
    const result = parseMailEnv(env, CONTEXT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      mailboxes: JSON.parse(env.MAIL_MAILBOXES),
      webBaseUrl: `https://mail.${DOMAIN}`,
      allowedOrigins: [`https://mail.${DOMAIN}`, "http://localhost:5178"],
      accessGroup: "eboard-mail",
      senderOrganization: "Stevens Blueprint",
      callbackUrls: [`https://mail.${DOMAIN}/callback`, "http://localhost:5178/callback"],
      logoutUrls: [`https://mail.${DOMAIN}/logout`, "http://localhost:5178/logout"],
      alertEmail: undefined,
      inboundKmsKeyArn: undefined,
      sendQuotaPerUserHour: 30,
      sendQuotaGlobalDay: 300,
    });
  });

  test("explicit quotas parse", () => {
    const result = parseMailEnv(validEnv({ MAIL_SEND_QUOTA_PER_USER_HOUR: "10", MAIL_SEND_QUOTA_GLOBAL_DAY: "100" }), CONTEXT);
    expect(result).toMatchObject({ ok: true, value: { sendQuotaPerUserHour: 10, sendQuotaGlobalDay: 100 } });
  });

  test("accepts a graph mailbox with statusDetail", () => {
    const env = validEnv({
      MAIL_MAILBOXES: JSON.stringify([
        mailbox(),
        mailbox({ id: "stevens", provider: "graph", address: "example@stevens.example.org", statusDetail: "Waiting for approval" }),
      ]),
    });
    expect(parseMailEnv(env, CONTEXT).ok).toBe(true);
  });

  test("inboundStatus is optional, accepts needs_response or resolved, and is passed on as given", () => {
    const env = validEnv({
      MAIL_MAILBOXES: JSON.stringify([
        mailbox({ inboundStatus: "needs_response" }),
        mailbox({ id: "design", address: `design@${DOMAIN}`, inboundStatus: "resolved" }),
      ]),
    });
    const result = parseMailEnv(env, CONTEXT);
    expect(result.ok && result.value?.mailboxes.map((m) => [m.id, m.inboundStatus])).toEqual([
      ["hello", "needs_response"],
      ["design", "resolved"],
    ]);
    // Unset stays unset; the mail function reads a missing value as needs_response.
    const plain = parseMailEnv(validEnv(), CONTEXT);
    expect(plain.ok && plain.value?.mailboxes.every((m) => !("inboundStatus" in m))).toBe(true);
  });

  test.each([["Resolved"], ["waiting"], ["resolve"], [""], [" resolved"], ["resolved "], [true], [1], [null], [["resolved"]]])(
    "rejects inboundStatus %j instead of falling back to needs_response",
    (value) => {
      const errors = errorsFor(validEnv({ MAIL_MAILBOXES: JSON.stringify([mailbox({ inboundStatus: value })]) })).join("\n");
      expect(errors).toMatch(/MAIL_MAILBOXES\[0\]\["inboundStatus"\]: must be one of needs_response, resolved/);
    },
  );

  test("the inboundStatus values match the mail function's", () => {
    const source = fs.readFileSync(path.join(__dirname, "..", "lambda", "mail-function", "src", "config.ts"), "utf8");
    const fnValues = /export const INBOUND_STATUSES = (\[.*\]) as const;/.exec(source)?.[1];
    expect(JSON.parse(fnValues!)).toEqual([...MAIL_INBOUND_STATUSES]);
  });

  test("rejects the removed allowedGroups and discord mailbox fields", () => {
    expect(errorsFor(validEnv({ MAIL_MAILBOXES: JSON.stringify([mailbox({ allowedGroups: ["mail-eboard"] })]) })).join("\n")).toMatch(
      /allowedGroups/,
    );
    expect(errorsFor(validEnv({ MAIL_MAILBOXES: JSON.stringify([mailbox({ discord: { enabled: false } })]) })).join("\n")).toMatch(
      /discord/,
    );
  });

  test("rejects the removed Discord bot settings as unknown", () => {
    const errors = errorsFor(
      validEnv({
        MAIL_DISCORD_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:123456789012:secret:mail/discord-AbC123",
        MAIL_DISCORD_GUILD_ID: "987654321098765432",
      }),
    ).join("\n");
    expect(errors).toMatch(/MAIL_DISCORD_SECRET_ARN is not a Blueprint Mail setting/);
    expect(errors).toMatch(/MAIL_DISCORD_GUILD_ID is not a Blueprint Mail setting/);
  });

  test("an SES mailbox id must equal its address's local part; other providers need not", () => {
    expect(errorsFor(validEnv({ MAIL_MAILBOXES: JSON.stringify([mailbox({ id: "hi" })]) })).join("\n")).toMatch(
      /mailbox "hi": an SES mailbox id must equal its address's local part \(hello\)/,
    );
    expect(parseMailEnv(validEnv(), CONTEXT).ok).toBe(true); // gmail id "gmail" with example@gmail.example.org
  });

  test("rejects an SES address outside the domain", () => {
    const env = validEnv({ MAIL_MAILBOXES: JSON.stringify([mailbox({ address: "hello@example.com" })]) });
    expect(errorsFor(env).join("\n")).toMatch(/must end with @example\.org/);
  });

  test("rejects a look-alike domain suffix", () => {
    const env = validEnv({ MAIL_MAILBOXES: JSON.stringify([mailbox({ address: "hello@sub.example.org" })]) });
    expect(errorsFor(env).join("\n")).toMatch(/must end with @example\.org/);
  });

  test("rejects duplicate ids and duplicate addresses", () => {
    const env = validEnv({ MAIL_MAILBOXES: JSON.stringify([mailbox(), mailbox()]) });
    const errors = errorsFor(env).join("\n");
    expect(errors).toMatch(/duplicate id/);
    expect(errors).toMatch(/duplicate address/);
  });

  test("rejects invalid ids, unknown keys and uppercase addresses", () => {
    expect(errorsFor(validEnv({ MAIL_MAILBOXES: JSON.stringify([mailbox({ id: "Hello" })]) })).join("\n")).toMatch(/id must match/);
    expect(errorsFor(validEnv({ MAIL_MAILBOXES: JSON.stringify([mailbox({ webhookUrl: "x" })]) })).join("\n")).toMatch(/webhookUrl/);
    expect(errorsFor(validEnv({ MAIL_MAILBOXES: JSON.stringify([mailbox({ address: `Hello@${DOMAIN}` })]) })).join("\n")).toMatch(
      /lowercase/,
    );
  });

  test("requires at least one SES mailbox, since an empty receipt rule would match the whole domain", () => {
    const env = validEnv({
      MAIL_MAILBOXES: JSON.stringify([mailbox({ id: "gmail", provider: "gmail", address: "example@gmail.example.org" })]),
    });
    expect(errorsFor(env).join("\n")).toMatch(/at least one SES mailbox/);
  });

  test("requires SES mailboxes to be stored by the existing receipt rule", () => {
    const env = validEnv({ MAIL_MAILBOXES: JSON.stringify([mailbox({ id: "npo", address: `npo@${DOMAIN}` })]) });
    expect(errorsFor(env).join("\n")).toMatch(/not a recipient of the existing receipt rule/);
  });

  test("requires EMAIL_DISCORD_MAPPINGS", () => {
    expect(errorsFor(validEnv(), { domainName: DOMAIN, emailDiscordRecipients: undefined }).join("\n")).toMatch(
      /requires EMAIL_DISCORD_MAPPINGS/,
    );
  });

  test.each([
    ["*"],
    ["https://mail.example.org/"],
    ["https://mail.example.org/app"],
    ["http://mail.example.org"],
    ["null"],
  ])("rejects allowed origin %j", (origin) => {
    expect(errorsFor(validEnv({ MAIL_ALLOWED_ORIGINS: origin })).join("\n")).toMatch(/MAIL_ALLOWED_ORIGINS/);
  });

  test.each([["http://mail.example.org/callback"], ["https://mail.example.org/callback#x"], ["not a url"]])(
    "rejects callback URL %j",
    (url) => {
      expect(errorsFor(validEnv({ MAIL_CALLBACK_URLS: url })).join("\n")).toMatch(/MAIL_CALLBACK_URLS/);
    },
  );

  test("MAIL_ALLOWED_ORIGINS is optional: unset means no CORS origins", () => {
    const result = parseMailEnv(validEnv({ MAIL_ALLOWED_ORIGINS: undefined }), CONTEXT);
    expect(result.ok && result.value?.allowedOrigins).toEqual([]);
  });

  test.each([
    ["http://mail.example.org"],
    ["https://mail.example.org/"],
    ["https://mail.example.org?x=1"],
    ["https://mail.example.org/app"],
    ["https://mail.example.org:8443"],
    ["https://mail.other.org"],
    ["https://example.org"],
    ["https://a.mail.example.org"],
  ])(
    "rejects web base URL %j",
    (url) => {
      expect(errorsFor(validEnv({ MAIL_WEB_BASE_URL: url })).join("\n")).toMatch(/MAIL_WEB_BASE_URL/);
    },
  );

  test("MAIL_ACCESS_GROUP defaults to eboard-mail and can be overridden", () => {
    const custom = parseMailEnv(validEnv({ MAIL_ACCESS_GROUP: "mail_admins" }), CONTEXT);
    expect(custom.ok && custom.value?.accessGroup).toBe("mail_admins");
  });

  test.each([["eboard mail"], ["[eboard]"], ["a,b"], ["x".repeat(129)]])("rejects access group %j", (group) => {
    expect(errorsFor(validEnv({ MAIL_ACCESS_GROUP: group })).join("\n")).toMatch(/MAIL_ACCESS_GROUP/);
  });

  test("MAIL_SENDER_ORGANIZATION defaults to Stevens Blueprint and can be overridden", () => {
    const custom = parseMailEnv(validEnv({ MAIL_SENDER_ORGANIZATION: " Example Club " }), CONTEXT);
    expect(custom.ok && custom.value?.senderOrganization).toBe("Example Club");
  });

  test.each([["Example <Club>"], ['Example "Club"'], ["Example (Club)"], ["Example, Club"], ["Club@example.org"], ["Example\tClub"], ["x".repeat(65)]])(
    "rejects sender organization %j",
    (value) => {
      expect(errorsFor(validEnv({ MAIL_SENDER_ORGANIZATION: value })).join("\n")).toMatch(/MAIL_SENDER_ORGANIZATION/);
    },
  );

  test("the sender organization check refuses the same characters as the mail function", () => {
    const source = fs.readFileSync(path.join(__dirname, "..", "lambda", "mail-function", "src", "sender.ts"), "utf8");
    const fnPattern = /export const SENDER_NAME_UNSAFE = \/(.+)\/;\n/.exec(source)?.[1];
    expect(fnPattern).toBe(SENDER_ORGANIZATION_UNSAFE.source);
  });

  test("MAIL_COGNITO_DOMAIN_PREFIX is no longer a setting", () => {
    expect(errorsFor(validEnv({ MAIL_COGNITO_DOMAIN_PREFIX: "example-mail" })).join("\n")).toMatch(
      /MAIL_COGNITO_DOMAIN_PREFIX is not a Blueprint Mail setting/,
    );
  });

  test.each([["0"], ["-1"], ["1.5"], ["yes"], ["30x"], ["0x10"]])("rejects quota %j", (value) => {
    expect(errorsFor(validEnv({ MAIL_SEND_QUOTA_PER_USER_HOUR: value })).join("\n")).toMatch(/positive integer/);
    expect(errorsFor(validEnv({ MAIL_SEND_QUOTA_GLOBAL_DAY: value })).join("\n")).toMatch(/positive integer/);
  });

  test("rejects a global quota above the SES limit and a per-user quota above the global one", () => {
    expect(errorsFor(validEnv({ MAIL_SEND_QUOTA_GLOBAL_DAY: "60000" })).join("\n")).toMatch(/SES limit/);
    expect(
      errorsFor(validEnv({ MAIL_SEND_QUOTA_PER_USER_HOUR: "500", MAIL_SEND_QUOTA_GLOBAL_DAY: "100" })).join("\n"),
    ).toMatch(/must not exceed MAIL_SEND_QUOTA_GLOBAL_DAY/);
  });

  test("rejects empty values, unknown MAIL_* names and settings without MAIL_MAILBOXES", () => {
    expect(errorsFor(validEnv({ MAIL_ALERT_EMAIL: "" })).join("\n")).toMatch(/MAIL_ALERT_EMAIL is set but empty/);
    expect(errorsFor(validEnv({ MAIL_DISCORD_SECRET: "x" })).join("\n")).toMatch(/MAIL_DISCORD_SECRET is not a Blueprint Mail setting/);
    expect(errorsFor({ MAIL_WEB_BASE_URL: `https://mail.${DOMAIN}` }).join("\n")).toMatch(/MAIL_MAILBOXES is required/);
  });

  test("rejects missing required settings and invalid JSON", () => {
    expect(errorsFor(validEnv({ MAIL_WEB_BASE_URL: undefined })).join("\n")).toMatch(/MAIL_WEB_BASE_URL is required/);
    expect(errorsFor(validEnv({ MAIL_MAILBOXES: "[{" })).join("\n")).toMatch(/valid JSON/);
    expect(errorsFor(validEnv({ MAIL_MAILBOXES: "{}" })).join("\n")).toMatch(/MAIL_MAILBOXES/);
  });

  test("rejects an invalid alert email and KMS key ARN", () => {
    expect(errorsFor(validEnv({ MAIL_ALERT_EMAIL: "alerts" })).join("\n")).toMatch(/MAIL_ALERT_EMAIL/);
    expect(errorsFor(validEnv({ MAIL_INBOUND_KMS_KEY_ARN: "alias/aws/s3" })).join("\n")).toMatch(/MAIL_INBOUND_KMS_KEY_ARN/);
  });
});
