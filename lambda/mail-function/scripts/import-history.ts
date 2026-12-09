/**
 * Copies mail that arrived before Blueprint Mail was deployed into Blueprint Mail.
 *
 * For each message stored in the inbound bucket, it reads only the headers and queues the envelope the
 * receipt handler would have queued, marked `backfill` so the conversation starts resolved and read.
 * Ingest skips a message it already has, so the import can be rerun. It prints counts only, never
 * message content. Dry run by default; pass --send to queue.
 *
 *   npx tsx scripts/import-history.ts --bucket <inbound bucket> --queue-url <ingest queue URL> \
 *     --mailboxes hello@sitblueprint.com,npo@sitblueprint.com,sponsor@sitblueprint.com [--send]
 */
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { ReceiptEnvelope } from "../src/domain.js";
import { SES_MESSAGE_ID } from "../src/ids.js";

const HEADER_BYTES = 64 * 1024;
/** Pause between queued messages, so ingest files them roughly in order rather than all at once. */
const SEND_GAP_MS = 1000;

/** The header block of a raw message, with folded lines joined. */
export function headerLines(raw: string): string[] {
  const end = raw.search(/\r?\n\r?\n/);
  const block = end === -1 ? raw : raw.slice(0, end);
  return block.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
}

function headerValues(lines: string[], name: string): string[] {
  const prefix = `${name.toLowerCase()}:`;
  return lines.filter((l) => l.toLowerCase().startsWith(prefix)).map((l) => l.slice(prefix.length).trim());
}

/**
 * SES reports pass/fail as PASS/FAIL and anything else (none, permerror, neutral) as GRAY. With several
 * results for one method (a message with more than one DKIM signature), any pass counts.
 */
function sesStatus(results: string[]): string | undefined {
  if (results.length === 0) return undefined;
  const r = results.map((x) => x.toLowerCase());
  return r.includes("pass") ? "PASS" : r.includes("fail") ? "FAIL" : "GRAY";
}

/** SES's own inbound servers, which add the topmost Received headers when they accept a message. */
const SES_RECEIVED = /\bby\s+inbound-smtp\.[a-z0-9-]+\.amazonaws\.com(?=[\s;]|$)/i;

/**
 * The envelope for a message SES stored at `key`, or undefined when the key is not an SES message id or
 * the message was not addressed to one of `accepted`. Recipients come from the `for` clause of the
 * Received headers SES added at the top of the message (the envelope recipients); Received headers
 * below them were written by other servers or the sender and are ignored. Verdicts come from the headers SES adds, and the
 * timestamp from the time the object was stored.
 */
export function envelopeFromStoredMail(
  stored: { key: string; lastModified: Date; raw: string },
  prefix: string,
  accepted: ReadonlySet<string>,
): ReceiptEnvelope | undefined {
  if (!stored.key.startsWith(prefix)) return undefined;
  const sesMessageId = stored.key.slice(prefix.length);
  if (!SES_MESSAGE_ID.test(sesMessageId)) return undefined;
  const lines = headerLines(stored.raw);
  const recipients = new Set<string>();
  // SES writes Return-Path, then its own Received header(s), then its verdict headers. Read only that
  // leading run of SES Received headers; anything lower was written by another server or the sender.
  for (const line of lines.slice(/^return-path:/i.test(lines[0] ?? "") ? 1 : 0)) {
    const by = /^received:/i.test(line) ? SES_RECEIVED.exec(line) : null;
    if (!by) break;
    // Only the part SES wrote: from its "by" clause up to the date, not the sender-supplied "from" clause.
    const received = line.slice(by.index).split(";")[0]!;
    for (const m of received.matchAll(/\bfor\s+<?([^\s<>;]+@[^\s<>;]+)>?/gi)) {
      const address = m[1]!.toLowerCase();
      if (accepted.has(address)) recipients.add(address);
    }
  }
  if (recipients.size === 0) return undefined;
  const ses = headerValues(lines, "Authentication-Results").find((v) => /^amazonses\.com\b/i.test(v)) ?? "";
  const result = (k: string) => sesStatus([...ses.matchAll(new RegExp(`(?:^|;)\\s*${k}=(\\w+)`, "gi"))].map((m) => m[1]!));
  return {
    sesMessageId,
    recipients: [...recipients],
    timestamp: stored.lastModified.toISOString(),
    verdicts: {
      spam: headerValues(lines, "X-SES-Spam-Verdict")[0],
      virus: headerValues(lines, "X-SES-Virus-Verdict")[0],
      spf: result("spf"),
      dkim: result("dkim"),
      dmarc: result("dmarc"),
    },
    backfill: true,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      bucket: { type: "string" },
      prefix: { type: "string", default: "emails/" },
      "queue-url": { type: "string" },
      mailboxes: { type: "string" },
      send: { type: "boolean", default: false },
    },
  });
  const bucket = values.bucket;
  const queueUrl = values["queue-url"];
  const accepted = new Set((values.mailboxes ?? "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean));
  if (!bucket || !queueUrl || accepted.size === 0) {
    throw new Error("Usage: import-history.ts --bucket <bucket> --queue-url <url> --mailboxes a@x,b@x [--prefix emails/] [--send]");
  }
  const s3 = new S3Client({});
  const sqs = new SQSClient({});
  const counts = new Map<string, number>();
  let skipped = 0;
  let queued = 0;
  let token: string | undefined;
  const objects: { key: string; lastModified: Date; size: number }[] = [];
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: values.prefix, ContinuationToken: token }));
    for (const obj of page.Contents ?? []) {
      if (obj.Key && obj.LastModified) objects.push({ key: obj.Key, lastModified: obj.LastModified, size: obj.Size ?? 0 });
    }
    token = page.NextContinuationToken;
  } while (token);
  // Oldest first, one at a time, so a reply is filed after the message it answers.
  objects.sort((a, b) => a.lastModified.getTime() - b.lastModified.getTime());
  for (const obj of objects) {
    if (obj.size === 0 || !SES_MESSAGE_ID.test(obj.key.slice(values.prefix!.length))) {
      skipped++;
      continue;
    }
    let res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: obj.key, Range: `bytes=0-${HEADER_BYTES - 1}` }));
    let raw = (await res.Body?.transformToString("latin1")) ?? "";
    if (raw.search(/\r?\n\r?\n/) === -1 && obj.size > HEADER_BYTES) {
      res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: obj.key }));
      raw = (await res.Body?.transformToString("latin1")) ?? "";
    }
    const envelope = envelopeFromStoredMail({ key: obj.key, lastModified: obj.lastModified, raw }, values.prefix!, accepted);
    if (!envelope) {
      skipped++;
      continue;
    }
    for (const r of envelope.recipients) counts.set(r, (counts.get(r) ?? 0) + 1);
    if (values.send) {
      await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify(envelope) }));
      queued++;
      await new Promise((r) => setTimeout(r, SEND_GAP_MS));
    }
  }
  for (const [address, n] of [...counts].sort()) console.log(`${address}: ${n}`);
  console.log(`skipped (other recipients or not a message): ${skipped}`);
  console.log(values.send ? `queued: ${queued}` : "dry run: nothing queued (pass --send to queue)");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
