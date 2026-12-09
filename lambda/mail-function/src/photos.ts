import type { PhotoContentType } from "./api-types.js";

export const PHOTO_TYPES = ["image/png", "image/jpeg", "image/webp"] as const satisfies readonly PhotoContentType[];
/** 1 MB. Enforced by the upload form's policy and checked again on confirm. */
export const PHOTO_MAX_BYTES = 1024 * 1024;
/** Server-generated part of a photo key: 128 random bits, hex. */
export const PHOTO_ID = /^[0-9a-f]{32}$/;
/** Cognito subs are UUIDs; anything else never becomes part of an object key. */
const SUB = /^[A-Za-z0-9-]{1,128}$/;

/** `photos/<sub>/<id>`, or undefined when either part could change the path. */
export function photoKey(sub: string, id: string): string | undefined {
  return SUB.test(sub) && PHOTO_ID.test(id) ? `photos/${sub}/${id}` : undefined;
}

/** Bytes `sniffPhotoType` needs. */
export const SNIFF_BYTES = 16;

/**
 * The image type the file's first bytes say it is, from the formats' signatures: PNG's 8-byte
 * signature, JPEG's SOI marker followed by a marker byte, and WebP's RIFF....WEBP header. Anything else
 * (SVG, HTML, GIF, a truncated file) is undefined.
 */
export function sniffPhotoType(head: Buffer): PhotoContentType | undefined {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 12 && head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return undefined;
}

/**
 * One line of display text: control characters and line breaks become spaces, bidirectional override
 * and isolate characters are removed (they can make text read differently from what was typed), runs
 * of whitespace become one space, and the ends are trimmed.
 */
export function plainLine(value: string): string {
  return value
    .replace(/[\p{Cc}\u2028\u2029]/gu, " ")
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Length as people count it: code points, so an emoji is one character. */
export const charCount = (value: string) => [...value].length;
