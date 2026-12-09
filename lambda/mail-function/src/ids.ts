import { randomBytes } from "node:crypto";

/** Time-ordered, URL-safe identifier: 9 base36 time chars + 12 random hex chars. */
export function newId(now = Date.now()): string {
  return `${now.toString(36).padStart(9, "0")}${randomBytes(6).toString("hex")}`;
}

export const ID_PATTERN = /^[0-9a-z]{9}[0-9a-f]{12}$/;
/**
 * SES receipt message IDs. AWS documents no format; its samples use letters (upper and lower case),
 * digits and hyphens. Lookups ignore case (see the ingest marker key); the raw S3 object keeps the exact ID.
 */
export const SES_MESSAGE_ID = /^[A-Za-z0-9-]{1,100}$/;
export const REQUEST_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
