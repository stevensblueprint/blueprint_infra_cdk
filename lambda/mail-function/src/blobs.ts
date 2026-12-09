import { createHmac, timingSafeEqual } from "node:crypto";
import { copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { BlobRef } from "./domain.js";

export interface ObjectInfo {
  size: number;
  contentType?: string;
}

/** A browser form upload: POST `fields` and then the file (field `file`) to `url`. */
export interface UploadForm {
  url: string;
  fields: Record<string, string>;
}

/** What the storage service itself enforces on a form upload, before our code sees the object. */
export interface UploadRules {
  /** The object's Content-Type must be exactly this. */
  contentType: string;
  /** The file must be 1 to `maxBytes` bytes. */
  maxBytes: number;
  ttlSeconds: number;
}

export interface BlobStore {
  /** Resolves undefined when the object does not exist. */
  get(ref: BlobRef): Promise<Buffer | undefined>;
  put(ref: BlobRef, body: Buffer | string, contentType: string): Promise<void>;
  /** Short-lived download link that always downloads (never renders inline). */
  downloadUrl(ref: BlobRef, filename: string, ttlSeconds: number): Promise<string>;
  /** Size and stored Content-Type, or undefined when the object does not exist. */
  head(ref: BlobRef): Promise<ObjectInfo | undefined>;
  /** The object's first `bytes` bytes (fewer if it is shorter), or undefined when it does not exist. */
  readStart(ref: BlobRef, bytes: number): Promise<Buffer | undefined>;
  /** Deletes the object; deleting a missing object succeeds. */
  delete(ref: BlobRef): Promise<void>;
  /** Copies the object's current bytes and Content-Type to `to`; false when `from` does not exist. */
  copy(from: BlobRef, to: BlobRef): Promise<boolean>;
  /** Short-lived link that shows the object inline, always served as `contentType`. */
  inlineUrl(ref: BlobRef, contentType: string, ttlSeconds: number): Promise<string>;
  /** A form the browser posts straight to storage, which writes exactly `ref` and enforces `rules`. */
  uploadForm(ref: BlobRef, rules: UploadRules): Promise<UploadForm>;
}

export class S3BlobStore implements BlobStore {
  constructor(private readonly s3 = new S3Client({})) {}

  async get(ref: BlobRef): Promise<Buffer | undefined> {
    try {
      const out = await this.s3.send(new GetObjectCommand({ Bucket: ref.bucket, Key: ref.key }));
      return Buffer.from(await out.Body!.transformToByteArray());
    } catch (err) {
      if ((err as { name?: string }).name === "NoSuchKey") return undefined;
      throw err;
    }
  }

  async put(ref: BlobRef, body: Buffer | string, contentType: string): Promise<void> {
    await this.s3.send(new PutObjectCommand({ Bucket: ref.bucket, Key: ref.key, Body: body, ContentType: contentType }));
  }

  async downloadUrl(ref: BlobRef, filename: string, ttlSeconds: number): Promise<string> {
    return getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: ref.bucket,
        Key: ref.key,
        ResponseContentType: "application/octet-stream",
        ResponseContentDisposition: contentDisposition(filename),
      }),
      { expiresIn: ttlSeconds },
    );
  }

  /**
   * A missing key answers 404 only to a caller allowed to list the bucket; the api function is not, so
   * S3 answers 403. The function can read every key it asks about here (photos/*), so 403 means missing.
   */
  async head(ref: BlobRef): Promise<ObjectInfo | undefined> {
    try {
      const out = await this.s3.send(new HeadObjectCommand({ Bucket: ref.bucket, Key: ref.key }));
      return { size: out.ContentLength ?? 0, ...(out.ContentType ? { contentType: out.ContentType } : {}) };
    } catch (err) {
      if (isMissing(err)) return undefined;
      throw err;
    }
  }

  async readStart(ref: BlobRef, bytes: number): Promise<Buffer | undefined> {
    try {
      const out = await this.s3.send(new GetObjectCommand({ Bucket: ref.bucket, Key: ref.key, Range: `bytes=0-${bytes - 1}` }));
      return Buffer.from(await out.Body!.transformToByteArray()).subarray(0, bytes);
    } catch (err) {
      if (isMissing(err)) return undefined;
      throw err;
    }
  }

  async delete(ref: BlobRef): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: ref.bucket, Key: ref.key }));
  }

  async copy(from: BlobRef, to: BlobRef): Promise<boolean> {
    try {
      await this.s3.send(
        new CopyObjectCommand({ Bucket: to.bucket, Key: to.key, CopySource: `${from.bucket}/${from.key.split("/").map(encodeURIComponent).join("/")}`, MetadataDirective: "COPY" }),
      );
      return true;
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
  }

  async inlineUrl(ref: BlobRef, contentType: string, ttlSeconds: number): Promise<string> {
    return getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: ref.bucket,
        Key: ref.key,
        ResponseContentType: contentType,
        ResponseContentDisposition: "inline",
        ResponseCacheControl: `private, max-age=${ttlSeconds}`,
      }),
      { expiresIn: ttlSeconds },
    );
  }

  /**
   * A presigned POST. Its policy fixes the key and Content-Type and limits the size, and S3 refuses any
   * form field the policy does not name, so the browser cannot choose a different key, type or ACL.
   */
  async uploadForm(ref: BlobRef, rules: UploadRules): Promise<UploadForm> {
    return createPresignedPost(this.s3, {
      Bucket: ref.bucket,
      Key: ref.key,
      Conditions: [
        ["content-length-range", 1, rules.maxBytes],
        ["eq", "$Content-Type", rules.contentType],
      ],
      Fields: { "Content-Type": rules.contentType },
      Expires: rules.ttlSeconds,
    });
  }
}

function isMissing(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e.name === "NoSuchKey" || e.name === "NotFound" || e.$metadata?.httpStatusCode === 404 || e.$metadata?.httpStatusCode === 403;
}

export function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  // RFC 5987 attr-chars: encodeURIComponent leaves ' ( ) * unescaped, so encode them too.
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** Form fields `FsBlobStore.uploadForm` issues; like S3, an upload carrying any other field is refused. */
const FS_UPLOAD_FIELDS = new Set(["key", "Content-Type", "policy", "signature"]);

/**
 * Local development and tests: one directory per bucket, with each object's Content-Type in a
 * `.meta.json` file beside it. Links and upload forms are HMAC-signed URLs on the dev server
 * (`linkBase` is its `/local-dev` prefix), and `acceptUpload` enforces an upload form's rules the way
 * S3 enforces a presigned POST policy.
 */
export class FsBlobStore implements BlobStore {
  constructor(
    private readonly root: string,
    private readonly linkBase: string,
    private readonly signingKey: string,
  ) {}

  private file(ref: BlobRef): string {
    const p = path.resolve(this.root, ref.bucket, ref.key);
    if (!p.startsWith(path.resolve(this.root) + path.sep)) throw new Error("Blob path escapes root");
    return p;
  }

  async get(ref: BlobRef): Promise<Buffer | undefined> {
    try {
      return await readFile(this.file(ref));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }

  async put(ref: BlobRef, body: Buffer | string, contentType?: string): Promise<void> {
    const f = this.file(ref);
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, body);
    await writeFile(`${f}.meta.json`, JSON.stringify(contentType ? { contentType } : {}));
  }

  async head(ref: BlobRef): Promise<ObjectInfo | undefined> {
    const f = this.file(ref);
    try {
      const { size } = await stat(f);
      const meta = JSON.parse(await readFile(`${f}.meta.json`, "utf8").catch(() => "{}")) as { contentType?: string };
      return { size, ...(meta.contentType ? { contentType: meta.contentType } : {}) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }

  async readStart(ref: BlobRef, bytes: number): Promise<Buffer | undefined> {
    return (await this.get(ref))?.subarray(0, bytes);
  }

  async delete(ref: BlobRef): Promise<void> {
    const f = this.file(ref);
    await rm(f, { force: true });
    await rm(`${f}.meta.json`, { force: true });
  }

  async copy(from: BlobRef, to: BlobRef): Promise<boolean> {
    const src = this.file(from);
    const dst = this.file(to);
    await mkdir(path.dirname(dst), { recursive: true });
    try {
      await copyFile(src, dst);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
    await copyFile(`${src}.meta.json`, `${dst}.meta.json`).catch(() => writeFile(`${dst}.meta.json`, "{}"));
    return true;
  }

  /** `purpose` keeps a download link, an inline link and an upload form from standing in for one another. */
  sign(purpose: string, ...parts: string[]): string {
    return createHmac("sha256", this.signingKey).update([purpose, ...parts].join("\n")).digest("hex");
  }

  private matches(signature: string, expected: string): boolean {
    const sig = Buffer.from(signature, "hex");
    const want = Buffer.from(expected, "hex");
    return sig.length === want.length && timingSafeEqual(sig, want);
  }

  async downloadUrl(ref: BlobRef, filename: string, ttlSeconds: number): Promise<string> {
    const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
    const q = new URLSearchParams({ b: ref.bucket, k: ref.key, f: filename, e: String(expires), s: this.sign("download", ref.bucket, ref.key, filename, String(expires)) });
    return `${this.linkBase}/download?${q}`;
  }

  verify(q: URLSearchParams): { ref: BlobRef; filename: string } | undefined {
    const ref = { bucket: q.get("b") ?? "", key: q.get("k") ?? "" };
    const filename = q.get("f") ?? "";
    const expires = Number(q.get("e"));
    if (!Number.isFinite(expires) || expires < Date.now() / 1000) return undefined;
    if (!this.matches(q.get("s") ?? "", this.sign("download", ref.bucket, ref.key, filename, String(q.get("e"))))) return undefined;
    return { ref, filename };
  }

  async inlineUrl(ref: BlobRef, contentType: string, ttlSeconds: number): Promise<string> {
    const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
    const q = new URLSearchParams({ b: ref.bucket, k: ref.key, t: contentType, e: String(expires), s: this.sign("inline", ref.bucket, ref.key, contentType, String(expires)) });
    return `${this.linkBase}/view?${q}`;
  }

  verifyInline(q: URLSearchParams): { ref: BlobRef; contentType: string } | undefined {
    const ref = { bucket: q.get("b") ?? "", key: q.get("k") ?? "" };
    const contentType = q.get("t") ?? "";
    const expires = Number(q.get("e"));
    if (!Number.isFinite(expires) || expires < Date.now() / 1000) return undefined;
    if (!this.matches(q.get("s") ?? "", this.sign("inline", ref.bucket, ref.key, contentType, String(q.get("e"))))) return undefined;
    return { ref, contentType };
  }

  async uploadForm(ref: BlobRef, rules: UploadRules): Promise<UploadForm> {
    const policy = Buffer.from(
      JSON.stringify({ b: ref.bucket, k: ref.key, t: rules.contentType, max: rules.maxBytes, e: Math.floor(Date.now() / 1000) + rules.ttlSeconds }),
    ).toString("base64url");
    return {
      url: `${this.linkBase}/upload`,
      fields: { key: ref.key, "Content-Type": rules.contentType, policy, signature: this.sign("upload", policy) },
    };
  }

  /** Stores a form upload if it meets its form's rules; otherwise stores nothing and says why. */
  async acceptUpload(fields: Record<string, string>, file: Buffer): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (Object.keys(fields).some((f) => !FS_UPLOAD_FIELDS.has(f))) return { ok: false, reason: "unexpected form field" };
    const policy = fields.policy ?? "";
    if (!this.matches(fields.signature ?? "", this.sign("upload", policy))) return { ok: false, reason: "bad signature" };
    const p = JSON.parse(Buffer.from(policy, "base64url").toString("utf8")) as { b: string; k: string; t: string; max: number; e: number };
    if (p.e < Date.now() / 1000) return { ok: false, reason: "expired" };
    if (fields.key !== p.k) return { ok: false, reason: "key does not match the policy" };
    if (fields["Content-Type"] !== p.t) return { ok: false, reason: "Content-Type does not match the policy" };
    if (file.length < 1 || file.length > p.max) return { ok: false, reason: "size outside content-length-range" };
    await this.put({ bucket: p.b, key: p.k }, file, p.t);
    return { ok: true };
  }
}
