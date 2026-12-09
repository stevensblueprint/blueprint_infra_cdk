import { describe, expect, it } from "vitest";
import { parseMailboxes } from "../src/config.js";

/**
 * The synth-time parser of the CDK app at the repository root: what it accepts is deployed to these
 * functions. Loaded by path at run time because the root is a CommonJS TypeScript project this
 * package's compiler settings do not cover.
 */
const ROOT_MAIL_CONFIG = new URL("../../../bin/mail-config.ts", import.meta.url).href;
const { parseMailEnv } = (await import(ROOT_MAIL_CONFIG)) as {
  parseMailEnv: (env: Record<string, string>, context: { domainName: string; emailDiscordRecipients: string[] }) => { ok: true; value?: { mailboxes: unknown[] } } | { ok: false; errors: string[] };
};

const CONTEXT = { domainName: "example.org", emailDiscordRecipients: ["hello@example.org"] };
const SES_HELLO = { id: "hello", provider: "ses", address: "hello@example.org", displayName: "Example" };

function synthAccepts(mailboxes: unknown[]): { ok: boolean; deployed?: unknown } {
  const result = parseMailEnv(
    {
      MAIL_WEB_BASE_URL: "https://mail.example.org",
      MAIL_CALLBACK_URLS: "https://mail.example.org/callback",
      MAIL_LOGOUT_URLS: "https://mail.example.org/logout",
      MAIL_MAILBOXES: JSON.stringify(mailboxes),
    },
    CONTEXT,
  );
  return result.ok ? { ok: true, deployed: result.value?.mailboxes } : { ok: false };
}

function runtimeAccepts(mailboxes: unknown): boolean {
  try {
    parseMailboxes(JSON.stringify(mailboxes));
    return true;
  } catch {
    return false;
  }
}

describe("mailbox configuration: synth and the functions agree", () => {
  const addresses = [
    "member@example.org",
    "first.last+tag@example.co.uk",
    "o'brien@example.com",
    "member@example", // no dot in the domain
    "member@localhost",
    "a@b@example.org",
    ".lead@example.org",
    "trail.@example.org",
    "x..y@example.org",
    "user@-example.org",
    "user@exa_mple.org",
    "user name@example.org",
    "üser@example.org",
    "user@example.o",
    "user@123.example.org",
  ];
  for (const address of addresses) {
    it(`agrees on a future-provider address ${JSON.stringify(address)}`, () => {
      const config = [SES_HELLO, { id: "gmail", provider: "gmail", address, displayName: "Example Gmail" }];
      const synth = synthAccepts(config);
      // Whatever synth lets through, the functions must start with.
      if (synth.ok) expect(runtimeAccepts(synth.deployed)).toBe(true);
      expect(synth.ok).toBe(runtimeAccepts(config));
    });
  }

  it("agrees on display names and status details at their limits", () => {
    for (const extra of [{ displayName: "x".repeat(80) }, { displayName: "x".repeat(81) }, { displayName: "" }, { statusDetail: "s".repeat(200) }, { statusDetail: "s".repeat(201) }]) {
      const config = [SES_HELLO, { id: "gmail", provider: "gmail", address: "member@example.org", displayName: "Example", ...extra }];
      expect(synthAccepts(config).ok).toBe(runtimeAccepts(config));
    }
  });

  it("measures the mailbox list in bytes, as the Lambda environment limit does", () => {
    // About 2,300 characters but over 3,000 bytes in UTF-8.
    const wide = Array.from({ length: 15 }, (_, i) => ({ id: `g${i}`, provider: "gmail", address: `m${i}@example.org`, displayName: "é".repeat(80) }));
    expect(JSON.stringify([SES_HELLO, ...wide]).length).toBeLessThan(3_000);
    expect(synthAccepts([SES_HELLO, ...wide]).ok).toBe(false);
  });
});
