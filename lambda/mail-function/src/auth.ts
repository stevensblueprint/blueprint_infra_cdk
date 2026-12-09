import type { Actor } from "./domain.js";
import { AppError } from "./errors.js";

/** Cognito group names this app accepts: no spaces, brackets or commas, so the claim forms below parse unambiguously. */
const GROUP_NAME = /^[A-Za-z0-9_-]{1,128}$/;

/** The Cognito group whose members may use Blueprint Mail, from the api function's ACCESS_GROUP variable. */
export function accessGroupFromEnv(env: Record<string, string | undefined> = process.env): string {
  const group = env.ACCESS_GROUP;
  if (!group || !GROUP_NAME.test(group)) throw new Error("ACCESS_GROUP must be set to the Cognito group name");
  return group;
}

/**
 * Reads `cognito:groups`. The HTTP API JWT authorizer passes array claims to
 * Lambda flattened into one string, "[eboard-mail admins]"; a JSON array
 * string or a real array is accepted too.
 */
export function groupsFromClaim(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((g): g is string => typeof g === "string");
  if (typeof value !== "string") return [];
  const text = value.trim();
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.filter((g): g is string => typeof g === "string");
    } catch {
      // Not JSON: the authorizer's "[a b]" form.
    }
  }
  return text
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .split(/[\s,]+/)
    .filter((g) => g.length > 0);
}

/**
 * Builds the caller from claims the HTTP API JWT authorizer already validated
 * (issuer, audience, expiry). Returns undefined when there is no usable
 * identity (401): access tokens are refused because they carry no email or
 * name to record on replies. Returns a forbidden error (403) for a signed-in
 * user of the shared pool who is not in the access group. Members of the
 * group may use every mailbox.
 */
export function actorFromClaims(
  claims: Record<string, unknown> | undefined,
  accessGroup: string,
): Actor | AppError | undefined {
  if (!claims) return undefined;
  const sub = typeof claims.sub === "string" ? claims.sub : undefined;
  if (!sub || claims.token_use !== "id") return undefined;
  if (!groupsFromClaim(claims["cognito:groups"]).includes(accessGroup)) {
    return new AppError("forbidden", "Your account doesn't have access to Blueprint Mail.");
  }
  const email = typeof claims.email === "string" ? claims.email : "";
  const given = typeof claims.given_name === "string" ? claims.given_name : "";
  const family = typeof claims.family_name === "string" ? claims.family_name : "";
  const name = (typeof claims.name === "string" && claims.name) || `${given} ${family}`.trim() || email || sub;
  return { sub, email, name };
}
