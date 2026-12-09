import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FsBlobStore } from "../src/blobs.js";
import { parseMailboxes, type AppConfig } from "../src/config.js";
import type { Actor, ReceiptEnvelope } from "../src/domain.js";
import { createMailTable, startDynamoLocal, type LocalDynamo } from "../src/local/dynamodb-local.js";
import { MailService } from "../src/service.js";
import { DynamoMailStore } from "../src/dynamo-store.js";
import { MemoryMailStore } from "../src/memory-store.js";
import type { MailStore } from "../src/store.js";
import { sesRfcMessageId, type MailTransport, type SendOutcome, type SendRawInput } from "../src/transport.js";

export const MAILBOXES = parseMailboxes(
  JSON.stringify([
    { id: "hello", provider: "ses", address: "hello@sitblueprint.com", displayName: "Stevens Blueprint" },
    { id: "npo", provider: "ses", address: "npo@sitblueprint.com", displayName: "Stevens Blueprint" },
    { id: "sponsor", provider: "ses", address: "sponsor@sitblueprint.com", displayName: "Stevens Blueprint" },
    { id: "design", provider: "ses", address: "design@sitblueprint.com", displayName: "Stevens Blueprint Design" },
    { id: "gmail", provider: "gmail", address: "club-inbox@example.org", displayName: "Stevens Blueprint" },
  ]),
);

export const alice: Actor = { sub: "sub-alice", email: "alice@example.org", name: "Alice Ng" };
export const bob: Actor = { sub: "sub-bob", email: "bob@example.org", name: "Bob Ruiz" };
export const dana: Actor = { sub: "sub-dana", email: "dana@example.org", name: "Dana Park" };
export const rosa: Actor = { sub: "sub-rosa", email: "rosa@example.org", name: "Rosa Diaz" };

export class FakeTransport implements MailTransport {
  calls: SendRawInput[] = [];
  /** Provider message IDs handed out, in call order (also for crashed sends). */
  providerIds: string[] = [];
  next: SendOutcome[] = [];
  delayMs = 0;
  /** Simulates the api process dying after SES accepted the message: the call throws instead of returning. */
  crashAfterSend = false;
  /** Runs after the provider accepted the message and before sendRaw returns (e.g. an early SES event). */
  during?: (input: SendRawInput, providerMessageId: string) => Promise<void>;
  rfcMessageId(providerMessageId: string): string {
    return sesRfcMessageId(providerMessageId, "us-east-1");
  }
  async sendRaw(input: SendRawInput): Promise<SendOutcome> {
    this.calls.push(input);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const outcome = this.next.shift() ?? { kind: "accepted", providerMessageId: `0100${randomUUID().replace(/-/g, "")}-000000` };
    const providerId = outcome.kind === "accepted" ? outcome.providerMessageId : `0100${randomUUID().replace(/-/g, "")}-000000`;
    this.providerIds.push(providerId);
    if (this.during) await this.during(input, providerId);
    if (this.crashAfterSend) throw new Error("Simulated crash after the provider accepted the message");
    return outcome;
  }
}

export interface Harness {
  service: MailService;
  store: MailStore;
  blobs: FsBlobStore;
  transport: FakeTransport;
  config: AppConfig;
  clock: { now: Date };
  deliver(raw: Buffer | string, recipients: string[], opts?: Partial<ReceiptEnvelope>): ReturnType<MailService["ingest"]>;
}

export type StoreKind = "memory" | "dynamodb";

/**
 * The store this test run uses, set per Vitest project (vitest.config.ts): the service and store
 * contract suites run once against each implementation.
 */
export function storeKind(): StoreKind {
  const kind = process.env.MAIL_TEST_STORE;
  if (kind !== "memory" && kind !== "dynamodb") throw new Error(`MAIL_TEST_STORE must be "memory" or "dynamodb" (got ${JSON.stringify(kind)})`);
  return kind;
}

/** A new, empty store of the run's kind (a fresh table for DynamoDB Local). */
export async function makeStore(kind: StoreKind = storeKind()): Promise<MailStore> {
  if (kind === "memory") return new MemoryMailStore();
  const ddb = await sharedDynamo();
  const table = `mail-${randomUUID()}`;
  await createMailTable(ddb.client, table);
  return new DynamoMailStore(table, ddb.client);
}

let dynamo: LocalDynamo | undefined;

export async function sharedDynamo(): Promise<LocalDynamo> {
  dynamo ??= await startDynamoLocal();
  return dynamo;
}

export function stopDynamo(): void {
  dynamo?.stop();
  dynamo = undefined;
}

export async function makeHarness(overrides: Partial<AppConfig> = {}): Promise<Harness> {
  const store = await makeStore();
  const dir = mkdtempSync(path.join(tmpdir(), "bp-mail-"));
  const config: AppConfig = {
    tableName: "mail-test",
    appBucket: "app-bucket",
    inboundBucket: "inbound-bucket",
    inboundPrefix: "emails/",
    mailboxes: MAILBOXES,
    webBaseUrl: "https://mail.example.test",
    quota: { perUserHour: 30, globalDay: 300 },
    senderOrganization: "Stevens Blueprint",
    ...overrides,
  };
  const blobs = new FsBlobStore(dir, "http://127.0.0.1:9/local-dev", "test-key");
  const transport = new FakeTransport();
  const clock = { now: new Date("2026-12-01T15:00:00.000Z") };
  const service = new MailService({ config, store, blobs, transport,
    // Each read advances one second so ordering in a test matches real elapsed time.
    now: () => (clock.now = new Date(clock.now.getTime() + 1000)),
  });
  return {
    service,
    store,
    blobs,
    transport,
    config,
    clock,
    async deliver(raw, recipients, opts = {}) {
      const sesMessageId = opts.sesMessageId ?? randomUUID().replace(/-/g, "").slice(0, 20);
      const key = { bucket: config.inboundBucket, key: `emails/${sesMessageId}` };
      await blobs.put(key, typeof raw === "string" ? Buffer.from(raw) : raw);
      clock.now = new Date(clock.now.getTime() + 60_000);
      return service.ingest(
        {
          sesMessageId,
          recipients: recipients.map((r) => r.toLowerCase()),
          timestamp: opts.timestamp ?? clock.now.toISOString(),
          verdicts: { spam: "PASS", virus: "PASS", spf: "PASS", dkim: "PASS", dmarc: "PASS", ...opts.verdicts },
          ...(opts.backfill ? { backfill: true } : {}),
        },
        () => blobs.get(key),
      );
    },
  };
}

export { mail, type MailSpec } from "../src/local/synthetic.js";

export const key = () => randomUUID();
