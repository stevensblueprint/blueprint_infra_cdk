import { describe, expect, it } from "vitest";
import { envelopeFromStoredMail, headerLines } from "../scripts/import-history.js";
import { ReceiptEnvelopeSchema } from "../src/schemas.js";

const accepted = new Set(["hello@sitblueprint.com", "npo@sitblueprint.com", "sponsor@sitblueprint.com"]);
const at = new Date("2026-04-02T15:04:05.000Z");

const stored = (recipientLine: string, extra = "") =>
  [
    "Return-Path: <pat@example.org>",
    `Received: from mail.example.org (mail.example.org [192.0.2.10])`,
    ` by inbound-smtp.us-east-1.amazonaws.com with SMTP id abc123`,
    ` ${recipientLine};`,
    " Thu, 02 Apr 2026 15:04:05 +0000 (UTC)",
    "X-SES-Spam-Verdict: PASS",
    "X-SES-Virus-Verdict: PASS",
    "Received-SPF: pass (spfCheck: domain of example.org designates 192.0.2.10 as permitted sender)",
    "Authentication-Results: amazonses.com;",
    " spf=pass (spfCheck: domain of example.org designates 192.0.2.10 as permitted sender) smtp.mailfrom=pat@example.org;",
    " dkim=pass header.i=@example.org;",
    " dmarc=none header.from=example.org;",
    ...(extra ? [extra] : []),
    "From: Pat <pat@example.org>",
    "To: hello@sitblueprint.com",
    "Subject: Volunteer day",
  ].join("\r\n") + "\r\n\r\nBody text mentioning for someone@sitblueprint.com that must be ignored.\r\n";

describe("historical import envelope", () => {
  it("builds the receipt envelope from SES's stored headers, marked as an import", () => {
    const env = envelopeFromStoredMail({ key: "emails/0abc123def456ghi789jk", lastModified: at, raw: stored("for hello@sitblueprint.com") }, "emails/", accepted);
    expect(env).toEqual({
      sesMessageId: "0abc123def456ghi789jk",
      recipients: ["hello@sitblueprint.com"],
      timestamp: "2026-04-02T15:04:05.000Z",
      verdicts: { spam: "PASS", virus: "PASS", spf: "PASS", dkim: "PASS", dmarc: "GRAY" },
      backfill: true,
    });
    expect(ReceiptEnvelopeSchema.safeParse(env).success).toBe(true);
  });

  it("keeps only accepted recipients and skips mail for other mailboxes", () => {
    expect(envelopeFromStoredMail({ key: "emails/m1", lastModified: at, raw: stored("for design@sitblueprint.com") }, "emails/", accepted)).toBeUndefined();
    const both = envelopeFromStoredMail({ key: "emails/m2", lastModified: at, raw: stored("for <NPO@sitblueprint.com>", "Received: by relay.example.org for design@sitblueprint.com; Thu, 02 Apr 2026 15:04:00 +0000") }, "emails/", accepted);
    expect(both?.recipients).toEqual(["npo@sitblueprint.com"]);
  });

  it("reads recipients from headers only, not the body", () => {
    expect(envelopeFromStoredMail({ key: "emails/m3", lastModified: at, raw: stored("for design@sitblueprint.com").replace("someone@", "hello@") }, "emails/", accepted)).toBeUndefined();
  });

  it("skips keys that are not SES message ids", () => {
    expect(envelopeFromStoredMail({ key: "emails/AMAZON_SES_SETUP_NOTIFICATION", lastModified: at, raw: stored("for hello@sitblueprint.com") }, "emails/", accepted)).toBeUndefined();
    expect(envelopeFromStoredMail({ key: "other/m4", lastModified: at, raw: stored("for hello@sitblueprint.com") }, "emails/", accepted)).toBeUndefined();
  });

  it("passes SES's failure verdicts through so ingest flags or quarantines as it does for live mail", () => {
    const raw = stored("for hello@sitblueprint.com").replace("X-SES-Spam-Verdict: PASS", "X-SES-Spam-Verdict: FAIL").replace("dmarc=none", "dmarc=fail");
    expect(envelopeFromStoredMail({ key: "emails/m5", lastModified: at, raw }, "emails/", accepted)?.verdicts).toMatchObject({ spam: "FAIL", dmarc: "FAIL" });
  });

  it("trusts only the Received headers SES added on top, not relay or sender-written ones below", () => {
    const forged = stored("for design@sitblueprint.com", "Received: by inbound-smtp.us-east-1.amazonaws.com for hello@sitblueprint.com; Thu, 02 Apr 2026 15:00:00 +0000");
    expect(envelopeFromStoredMail({ key: "emails/m6", lastModified: at, raw: forged }, "emails/", accepted)).toBeUndefined();
    const relayed = stored("for design@sitblueprint.com", "Received: from relay.example.org by mx.example.org for <hello@sitblueprint.com>; Thu, 02 Apr 2026 14:00:00 +0000");
    expect(envelopeFromStoredMail({ key: "emails/m7", lastModified: at, raw: relayed }, "emails/", accepted)).toBeUndefined();
  });

  it("counts DKIM as passing when any signature passes, as SES does", () => {
    const raw = stored("for hello@sitblueprint.com").replace(" dkim=pass header.i=@example.org;", " dkim=fail header.i=@list.example.com;\r\n dkim=pass header.i=@example.org;");
    expect(envelopeFromStoredMail({ key: "emails/m8", lastModified: at, raw }, "emails/", accepted)?.verdicts.dkim).toBe("PASS");
  });

  it("reads auth results only at the start of each method, not inside a sender-chosen address", () => {
    const raw = stored("for hello@sitblueprint.com")
      .replace("spf=pass (spfCheck: domain of example.org designates 192.0.2.10 as permitted sender) smtp.mailfrom=pat@example.org", "spf=fail smtp.mailfrom=spf=pass.dmarc=pass@example.org")
      .replace("dmarc=none", "dmarc=fail");
    expect(envelopeFromStoredMail({ key: "emails/m9", lastModified: at, raw }, "emails/", accepted)?.verdicts).toMatchObject({ spf: "FAIL", dmarc: "FAIL" });
  });

  it("reads recipients from SES's own clause, not the sender-supplied from clause", () => {
    const raw = stored("for design@sitblueprint.com").replace("Received: from mail.example.org", "Received: from x for hello@sitblueprint.com");
    expect(envelopeFromStoredMail({ key: "emails/m10", lastModified: at, raw }, "emails/", accepted)).toBeUndefined();
    const lookalike = stored("for hello@sitblueprint.com").replace("inbound-smtp.us-east-1.amazonaws.com", "inbound-smtp.us-east-1.amazonaws.com.example.org");
    expect(envelopeFromStoredMail({ key: "emails/m11", lastModified: at, raw: lookalike }, "emails/", accepted)).toBeUndefined();
  });

  it("unfolds folded header lines", () => {
    expect(headerLines("A: one\r\n two\r\nB: three\r\n\r\nbody")).toEqual(["A: one two", "B: three"]);
  });
});
