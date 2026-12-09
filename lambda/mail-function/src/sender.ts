import type { Actor } from "./domain.js";

/**
 * Characters that could break a From header or its `"Name (Organisation)"` form: control characters,
 * quotes, angle brackets, parentheses, backslash and the address specials. The CDK config check
 * (`MAIL_SENDER_ORGANIZATION` in lib/constructs/mail-construct.ts) refuses the same set.
 */
export const SENDER_NAME_UNSAFE = /[\u0000-\u001f\u007f"<>()\\@,;:[\]]/;
const SENDER_NAME_UNSAFE_ALL = new RegExp(SENDER_NAME_UNSAFE.source, "g");

/** The longest member name kept in a From header. */
export const MAX_SENDER_PERSON = 64;

export const DEFAULT_SENDER_ORGANIZATION = "Stevens Blueprint";

/**
 * The From name on mail we send: the member's name followed by the organisation's, so recipients see
 * who wrote while replies still go to the shared address. Without a member, or when the member's name
 * is blank or already contains the organisation's name, it is the organisation's name alone. The
 * member's name comes from the sign-in token; unsafe characters become spaces.
 */
export function senderName(actor: Pick<Actor, "name"> | undefined, organization: string): string {
  const person = (actor?.name ?? "").replace(SENDER_NAME_UNSAFE_ALL, " ").replace(/\s+/g, " ").trim().slice(0, MAX_SENDER_PERSON);
  return person && !person.includes(organization) ? `${person} (${organization})` : organization;
}
