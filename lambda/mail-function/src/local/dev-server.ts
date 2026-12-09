/**
 * Local Blueprint Mail API for frontend work: `npm run dev`.
 *
 * Storage is chosen by MAIL_STORE: "dynamodb" (DynamoDB Local in memory, needs
 * Java 17) or "memory" (the in-process MemoryMailStore). Unset, it uses DynamoDB
 * Local when Java and the jar are present and the memory store otherwise, and
 * says which on start. Either way the data is reseeded on every start. Files go
 * under MAIL_DEV_DATA_DIR (default .local/dev-data, emptied on start), and a transport
 * writes sent MIME to <data dir>/outbox instead of sending.
 * Auth is `Authorization: Bearer local-dev:<userId>` with the users below. It
 * listens on 127.0.0.1 only and is never bundled into a Lambda.
 */
import "./dev-env.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { contentDisposition, FsBlobStore } from "../blobs.js";
import { parseMailboxes, type AppConfig } from "../config.js";
import { actorFromClaims } from "../auth.js";
import type { Actor } from "../domain.js";
import { AppError } from "../errors.js";
import { handleApi } from "../http/router.js";
import { MailService } from "../service.js";
import { DynamoMailStore } from "../dynamo-store.js";
import { MemoryMailStore } from "../memory-store.js";
import type { MailStore } from "../store.js";
import type { MailTransport, SendOutcome, SendRawInput } from "../transport.js";
import { createMailTable, dynamoLocalAvailable, startDynamoLocal } from "./dynamodb-local.js";
import { resetDevDataDir } from "./data-dir.js";
import { mail, type MailSpec } from "./synthetic.js";
import * as shapes from "./shapes.js";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 8787);
const MAX_BODY = 8 * 1024 * 1024;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// .local/dev-data: the earlier default, .local/dev, carries no marker of the current kind, so the
// server would refuse to empty it; it is left as it was.
const dataDir = path.resolve(root, process.env.MAIL_DEV_DATA_DIR ?? ".local/dev-data");

/** Body of the local-only "simulate an inbound message" route. */
const LocalInboundSchema = z.object({
  mailboxId: z.string(),
  from: z.string().min(1),
  subject: z.string().min(1),
  text: z.string().optional(),
  inReplyTo: z.string().optional(),
});

/** The named mail shapes (shapes.ts) the "deliver a shape" route can send. */
const SHAPES = {
  gmailReply: shapes.gmailReply,
  outlookReply: shapes.outlookReply,
  plainReply: shapes.plainReply,
  forward: shapes.forward,
  nestedForward: shapes.nestedForward,
  quotedInvite: shapes.quotedInvite,
  platformInvite: shapes.platformInvite,
  icsAttachmentInvite: shapes.icsAttachmentInvite,
  newsletter: shapes.newsletter,
  withAttachments: shapes.withAttachments,
  longSubject: shapes.longSubject,
  prefixedSubjects: shapes.prefixedSubjects,
  emojiSubject: shapes.emojiSubject,
  emptySubject: shapes.emptySubject,
  spanish: shapes.spanish,
  spanishReply: shapes.spanishReply,
  japanese: shapes.japanese,
  formNotification: shapes.formNotification,
} satisfies Record<string, (o: shapes.ShapeOptions) => MailSpec | MailSpec[]>;

/** Body of the local-only "deliver a shape" route; a batch and an out-of-office reply take extra fields. */
const LocalShapeSchema = z.discriminatedUnion("shape", [
  z.object({ mailboxId: z.string(), shape: z.enum(Object.keys(SHAPES) as [keyof typeof SHAPES, ...(keyof typeof SHAPES)[]]), tag: z.string().max(40).optional() }),
  z.object({ mailboxId: z.string(), shape: z.literal("noticeBatch"), count: z.number().int().min(1).max(20), tag: z.string().max(40).optional() }),
  z.object({ mailboxId: z.string(), shape: z.literal("outOfOffice"), inReplyTo: z.string().min(3), originalSubject: z.string().min(1) }),
]);

/** The access group, as ACCESS_GROUP sets it on the deployed api function. */
const DEV_ACCESS_GROUP = "eboard-mail";

/**
 * Fictional members of the shared pool. Everyone in the access group can use
 * every mailbox; erin is signed in but not in the group, so the API answers
 * 403 for her, as it would in production.
 */
export const DEV_USERS: (Actor & { id: string; groups: string[] })[] = [
  { id: "alice", sub: "local-alice", email: "alice@example.org", name: "Alice Ng", groups: [DEV_ACCESS_GROUP] },
  { id: "bob", sub: "local-bob", email: "bob@example.org", name: "Bob Ruiz", groups: [DEV_ACCESS_GROUP] },
  { id: "dana", sub: "local-dana", email: "dana@example.org", name: "Dana Park", groups: [DEV_ACCESS_GROUP] },
  { id: "erin", sub: "local-erin", email: "erin@example.org", name: "Erin Cole", groups: [] },
];

const MAILBOXES = [
  { id: "hello", provider: "ses", address: "hello@sitblueprint.com", displayName: "Stevens Blueprint" },
  { id: "npo", provider: "ses", address: "npo@sitblueprint.com", displayName: "Stevens Blueprint" },
  { id: "sponsor", provider: "ses", address: "sponsor@sitblueprint.com", displayName: "Stevens Blueprint" },
  { id: "design", provider: "ses", address: "design@sitblueprint.com", displayName: "Stevens Blueprint Design", inboundStatus: "resolved" },
  { id: "gmail", provider: "gmail", address: "club-inbox@example.org", displayName: "Stevens Blueprint", statusDetail: "Gmail is not connected yet." },
  { id: "stevens", provider: "graph", address: "campus-inbox@example.org", displayName: "Stevens Blueprint", statusDetail: "Waiting on Stevens IT approval." },
];

/**
 * Writes each send to <data dir>/outbox. A subject containing [simulate:unknown],
 * [simulate:rejected] or [simulate:throttled] returns that outcome instead, so the
 * web app's failure states can be exercised.
 */
class OutboxTransport implements MailTransport {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }
  /** Outbox files keep our Message-ID; nothing rewrites it locally. */
  rfcMessageId(providerMessageId: string): string {
    return `<${providerMessageId}@outbox.invalid>`;
  }
  async sendRaw(input: SendRawInput): Promise<SendOutcome> {
    const simulated = /\[simulate:(unknown|rejected|throttled)\]/.exec(input.raw.toString("utf8", 0, 64 * 1024))?.[1];
    if (simulated === "unknown") return { kind: "unknown", message: "Simulated: no confirmation from the provider." };
    if (simulated === "rejected" || simulated === "throttled") return { kind: simulated, message: `Simulated ${simulated} send.` };
    const id = `local-${randomUUID()}`;
    writeFileSync(path.join(this.dir, `${id}.eml`), input.raw);
    return { kind: "accepted", providerMessageId: id };
  }
}

/** Runs the same claim check as the deployed API, with the claims the JWT authorizer would pass. */
function actorFrom(req: IncomingMessage): Actor | AppError | undefined {
  const m = /^Bearer local-dev:([a-z]{1,32})$/.exec(req.headers.authorization ?? "");
  const user = m ? DEV_USERS.find((u) => u.id === m[1]) : undefined;
  if (!user) return undefined;
  return actorFromClaims(
    { sub: user.sub, token_use: "id", email: user.email, name: user.name, "cognito:groups": `[${user.groups.join(" ")}]` },
    DEV_ACCESS_GROUP,
  );
}

async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined;
}

/** Parses a multipart form the way a fetch() Request does; undefined when it is not one or is too large. */
async function readForm(req: IncomingMessage): Promise<FormData | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  const type = req.headers["content-type"] ?? "";
  if (!type.startsWith("multipart/form-data")) return undefined;
  return new Request("http://local-dev/", { method: "POST", headers: { "content-type": type }, body: Buffer.concat(chunks) }).formData().catch(() => undefined);
}

const UPLOAD_CORS = { "access-control-allow-origin": "*" };

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

async function seed(service: MailService, deliver: (spec: MailSpec, to: string) => Promise<string>): Promise<void> {
  const { id: _a, groups: _ag, ...alice } = DEV_USERS[0]!;
  const { id: _b, groups: _bg, ...bob } = DEV_USERS[1]!;
  // Shapes of mail the club receives (shapes.ts), older than the conversations below.
  for (const spec of [
    shapes.longSubject(),
    ...shapes.noticeBatch(3),
    shapes.japanese(),
    shapes.emojiSubject(),
    shapes.quotedInvite(),
    shapes.forward(),
    shapes.gmailReply(),
  ]) {
    await deliver(spec, spec.to);
  }
  await deliver(
    {
      from: "Priya Raman <priya@harborlight.example.org>",
      to: "hello@sitblueprint.com",
      subject: "Volunteer scheduling app for Harborlight Pantry",
      text: "Hi Blueprint team,\n\nWe run a food pantry with about 60 volunteers and track shifts in a shared spreadsheet that keeps breaking. Would your team consider a scheduling tool for next semester?\n\nThanks,\nPriya",
    },
    "hello@sitblueprint.com",
  );
  await deliver(
    {
      from: "Marcus Lee <marcus@northfieldarts.example.org>",
      to: "npo@sitblueprint.com",
      subject: "Application: Northfield Arts Collective",
      text: "Attached is our completed application for the spring cycle. Happy to meet whenever works.\n\nMarcus",
      attachments: [{ filename: "northfield-application.txt", content: "Organization: Northfield Arts Collective (fictional)\nProject: class registration site\n", contentType: "text/plain" }],
    },
    "npo@sitblueprint.com",
  );
  await deliver(
    {
      from: "Jordan Ellis <jordan@quarrysoftware.example.com>",
      to: "sponsor@sitblueprint.com",
      subject: "Spring sponsorship tiers",
      html: '<p>Hello,</p><p>Quarry Software would like to sponsor your spring showcase. Could you send the tiers?</p><p><img src="https://tracker.example.com/pixel.gif" width="1" height="1" alt=""></p><p>Best,<br>Jordan</p>',
    },
    "sponsor@sitblueprint.com",
  );
  await deliver(
    {
      from: "Design Tool <no-reply@account.example.com>",
      to: "design@sitblueprint.com",
      subject: "Your sign-in code is 482913",
      text: "Use 482913 to sign in. It expires in 10 minutes.",
    },
    "design@sitblueprint.com",
  );

  await service.createSignature(alice, {
    name: "Alice (E-Board)",
    html: "<p>Alice Ng<br>Stevens Blueprint E-Board<br><a href=\"https://sitblueprint.com\">sitblueprint.com</a></p>",
    isDefault: true,
  });
  await service.createTemplate(bob, {
    name: "Project intake: next steps",
    subject: "Next steps for your Blueprint project",
    html: "<p>Hi there,</p><p>Thanks for applying to work with Stevens Blueprint. Our next steps are:</p><ol><li>A 30-minute intro call</li><li>A short scoping document</li><li>A decision at our next E-Board meeting</li></ol><p>Reply with a few times that work for you.</p>",
  });

  const list = await service.listConversations({ view: "all" });
  const pantry = list.conversations.find((c) => c.subject.startsWith("Volunteer scheduling"));
  if (pantry) {
    await service.reply(alice, pantry.mailboxId, pantry.id, {
      requestKey: randomUUID(),
      to: [{ address: "priya@harborlight.example.org", name: "Priya Raman" }],
      cc: [],
      html: "<p>Hi Priya,</p><p>Thanks for reaching out. Could you share <strong>how shifts are assigned today</strong>? We review projects at our next meeting.</p><p>Alice Ng<br>Stevens Blueprint E-Board</p>",
    });
  }
}

/** MAIL_STORE, checked before anything on disk changes. */
function requestedStore(): "memory" | "dynamodb" | undefined {
  const requested = process.env.MAIL_STORE;
  if (requested !== undefined && requested !== "memory" && requested !== "dynamodb") {
    throw new Error(`MAIL_STORE must be "memory" or "dynamodb" (got "${requested}").`);
  }
  return requested;
}

/** The store MAIL_STORE asks for; an explicit choice that cannot start is an error, never a silent switch. */
async function openStore(table: string, requested: "memory" | "dynamodb" | undefined): Promise<{ store: MailStore; label: string; stop: () => void }> {
  const kind = requested ?? (dynamoLocalAvailable() ? "dynamodb" : "memory");
  if (kind === "memory") {
    const why = requested ? "MAIL_STORE=memory" : "Java or DynamoDB Local not found; run scripts/fetch-dynamodb-local.sh with Java 17 to use it";
    return { store: new MemoryMailStore(), label: `in-memory store (${why})`, stop: () => {} };
  }
  const dynamo = await startDynamoLocal();
  await createMailTable(dynamo.client, table);
  return { store: new DynamoMailStore(table, dynamo.client), label: `DynamoDB Local at ${dynamo.endpoint}`, stop: () => dynamo.stop() };
}

async function main(): Promise<void> {
  // Every setting is checked before the data directory is touched.
  const requested = requestedStore();
  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) throw new Error(`PORT must be a port number (got "${process.env.PORT}").`);
  const table = "blueprint-mail-local";
  const config: AppConfig = {
    tableName: table,
    appBucket: "app",
    inboundBucket: "inbound",
    inboundPrefix: "emails/",
    mailboxes: parseMailboxes(JSON.stringify(MAILBOXES)),
    webBaseUrl: process.env.WEB_BASE_URL ?? "http://localhost:5173",
    quota: { perUserHour: 30, globalDay: 300 },
    senderOrganization: "Stevens Blueprint",
  };
  resetDevDataDir(dataDir);
  const storage = await openStore(table, requested);
  const blobs = new FsBlobStore(path.join(dataDir, "blobs"), `http://${HOST}:${PORT}/local-dev`, randomUUID());
  const service = new MailService({
    config,
    store: storage.store,
    blobs,
    transport: new OutboxTransport(path.join(dataDir, "outbox")),
  });

  const deliver = async (spec: MailSpec, to: string): Promise<string> => {
    const sesMessageId = randomUUID().replace(/-/g, "").slice(0, 20);
    const ref = { bucket: config.inboundBucket, key: `${config.inboundPrefix}${sesMessageId}` };
    await blobs.put(ref, await mail(spec));
    const pass = { spam: "PASS", virus: "PASS", spf: "PASS", dkim: "PASS", dmarc: "PASS" } as const;
    await service.ingest({ sesMessageId, recipients: [to.toLowerCase()], timestamp: new Date().toISOString(), verdicts: { ...pass } }, () => blobs.get(ref));
    return sesMessageId;
  };
  await seed(service, deliver);

  const server = createServer(async (req, res) => {
    try {
      if (!isLoopback(req.socket.remoteAddress)) return send(res, 403, { error: { code: "forbidden", message: "Local only." } });
      const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);

      if (req.method === "GET" && url.pathname === "/api/local-dev/users") {
        return send(res, 200, DEV_USERS.map(({ id, name, email }) => ({ id, name, email })));
      }
      if (req.method === "GET" && url.pathname === "/local-dev/download") {
        const hit = blobs.verify(url.searchParams);
        const body = hit && (await blobs.get(hit.ref));
        if (!hit || !body) return send(res, 404, { error: { code: "not_found", message: "Link expired or invalid." } });
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          // The header S3 serves for a signed download link (blobs.ts), non-ASCII names included.
          "content-disposition": contentDisposition(hit.filename),
          "cache-control": "no-store",
        });
        return res.end(body);
      }
      // Photo uploads post straight here from the web app's own dev origin, as they would to S3, so
      // these two routes answer CORS; the form's signature is what authorizes the upload.
      if (url.pathname === "/local-dev/upload" && req.method === "OPTIONS") {
        res.writeHead(204, { ...UPLOAD_CORS, "access-control-allow-methods": "POST", "access-control-max-age": "600" });
        return res.end();
      }
      if (url.pathname === "/local-dev/upload" && req.method === "POST") {
        const form = await readForm(req);
        const file = form?.get("file");
        const fields = form ? Object.fromEntries([...form.entries()].filter(([k]) => k !== "file").map(([k, v]) => [k, String(v)])) : {};
        const result = file instanceof Blob ? await blobs.acceptUpload(fields, Buffer.from(await file.arrayBuffer())) : { ok: false as const, reason: "no file field" };
        if (!result.ok) {
          res.writeHead(403, { ...UPLOAD_CORS, "content-type": "text/plain" });
          return res.end(`Upload refused: ${result.reason}`);
        }
        res.writeHead(204, UPLOAD_CORS);
        return res.end();
      }
      if (req.method === "GET" && url.pathname === "/local-dev/view") {
        const hit = blobs.verifyInline(url.searchParams);
        const body = hit && (await blobs.get(hit.ref));
        if (!hit || !body) return send(res, 404, { error: { code: "not_found", message: "Link expired or invalid." } });
        res.writeHead(200, { "content-type": hit.contentType, "content-disposition": "inline", "x-content-type-options": "nosniff", "cache-control": "private, max-age=3600" });
        return res.end(body);
      }
      // Simulates a new inbound message: { mailboxId, from, subject, text, inReplyTo? }. Returns the
      // SES message ID so the "Open email" route (/m/{mailboxId}/ses/{sesMessageId}) can be tried.
      if (req.method === "POST" && url.pathname === "/api/local-dev/inbound") {
        const caller = actorFrom(req);
        if (!caller) return send(res, 401, { error: { code: "unauthenticated", message: "Pick a local user." } });
        if (caller instanceof AppError) return send(res, caller.status, caller.toBody());
        let raw: unknown;
        try {
          raw = JSON.parse((await readBody(req)) ?? "{}");
        } catch {
          raw = undefined;
        }
        const parsed = LocalInboundSchema.safeParse(raw);
        const b = parsed.success ? parsed.data : undefined;
        const box = b && config.mailboxes.find((m) => m.id === b.mailboxId && m.provider === "ses");
        if (!b || !box) return send(res, 400, { error: { code: "invalid", message: "mailboxId (SES), from and subject are required." } });
        const sesMessageId = await deliver({ from: b.from, to: box.address, subject: b.subject, text: b.text ?? "", inReplyTo: b.inReplyTo, references: b.inReplyTo }, box.address);
        return send(res, 200, { ok: true, mailboxId: box.id, sesMessageId });
      }
      // Delivers one of the named shapes (shapes.ts): { mailboxId, shape, tag? }, plus count for
      // noticeBatch and inReplyTo and originalSubject for outOfOffice. Returns the subjects delivered.
      if (req.method === "POST" && url.pathname === "/api/local-dev/inbound-shape") {
        const caller = actorFrom(req);
        if (!caller) return send(res, 401, { error: { code: "unauthenticated", message: "Pick a local user." } });
        if (caller instanceof AppError) return send(res, caller.status, caller.toBody());
        let raw: unknown;
        try {
          raw = JSON.parse((await readBody(req)) ?? "{}");
        } catch {
          raw = undefined;
        }
        const parsed = LocalShapeSchema.safeParse(raw);
        const b = parsed.success ? parsed.data : undefined;
        const box = b && config.mailboxes.find((m) => m.id === b.mailboxId && m.provider === "ses");
        if (!b || !box) return send(res, 400, { error: { code: "invalid", message: "mailboxId (SES) and a known shape are required." } });
        const options = { to: box.address, ...("tag" in b && b.tag ? { tag: b.tag } : {}) };
        const built =
          b.shape === "noticeBatch"
            ? shapes.noticeBatch(b.count, options)
            : b.shape === "outOfOffice"
              ? shapes.outOfOffice(b.inReplyTo, b.originalSubject, options)
              : SHAPES[b.shape](options);
        const specs = Array.isArray(built) ? built : [built];
        for (const spec of specs) await deliver(spec, box.address);
        return send(res, 200, { ok: true, mailboxId: box.id, subjects: specs.map((s) => s.subject) });
      }
      if (url.pathname.startsWith("/api/")) {
        const query = Object.fromEntries(url.searchParams);
        const result = await handleApi({ method: req.method ?? "GET", path: url.pathname, query, body: await readBody(req) }, actorFrom(req), service);
        return send(res, result.status, result.body);
      }
      send(res, 404, { error: { code: "not_found", message: "Not found" } });
    } catch (err) {
      console.error("dev-server error:", err instanceof Error ? err.message : String(err));
      if (!res.headersSent) send(res, 500, { error: { code: "internal", message: "Local server error." } });
    }
  });

  const stop = () => {
    server.close();
    storage.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  server.listen(PORT, HOST, () => {
    console.log(`Blueprint Mail local API on http://${HOST}:${PORT}/api (users: ${DEV_USERS.map((u) => u.id).join(", ")})`);
    console.log(`Storage: ${storage.label}`);
    const outbox = path.join(dataDir, "outbox");
    const shown = path.relative(process.cwd(), outbox);
    console.log(`Sent mail is written to ${shown.startsWith("..") ? outbox : shown}`);
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
