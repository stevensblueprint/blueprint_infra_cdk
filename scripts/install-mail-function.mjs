#!/usr/bin/env node
/**
 * Root `postinstall`: installs lambda/mail-function from its own lock file, which synthesis bundles
 * into the Blueprint Mail Lambdas. It never fails a root install that does not need Mail.
 *
 *   node scripts/install-mail-function.mjs              install (what `npm ci` at the root runs)
 *   node scripts/install-mail-function.mjs --dry-run    print the decision as JSON, change nothing
 *       [--node-version=20.19.0]                        decide for another Node version (dry run only)
 *
 * - Node 22.12+ on the 22 line, 24, or 26+ (the floor of the Mail tests' tools): the full locked tree,
 *   `npm ci`, under the caller's own engine settings.
 * - Older Node (the root itself needs 20+ for aws-cdk-lib): only the functions' runtime packages,
 *   `npm ci --omit=dev --engine-strict=false`. Those packages are bundled for Lambda's Node 24 runtime
 *   and never run on this machine, so their engine ranges do not apply here; the test tools that do
 *   run here (Vitest, tsx) are left out. Synthesis and deploys work; the Mail tests need a newer Node.
 * - BLUEPRINT_SKIP_MAIL_INSTALL=1: nothing is installed.
 * - If the install fails and no MAIL_* setting is present (in the environment or in .env), the root
 *   install continues with a warning: a stack without Mail never bundles these functions. With Mail
 *   configured, the failure fails the root install, since synthesis would fail later anyway.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PREFIX = "lambda/mail-function";
const FLOOR = "22.12 on the 22 line, 24, or 26+";

/** Whether `version` (x.y.z) meets the Mail test tools' range: ^22.12.0 || ^24.0.0 || >=26.0.0. */
export function fullTreeSupported(version) {
  const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
  return (major === 22 && minor >= 12) || major === 24 || major >= 26;
}

/** Whether Blueprint Mail is configured: any MAIL_* variable in the environment or in .env. */
export function mailConfigured(env, dotenvText) {
  if (Object.keys(env).some((k) => k.startsWith("MAIL_") && env[k] !== "")) return true;
  return /^\s*(?:export\s+)?MAIL_[A-Z0-9_]*\s*=\s*\S/m.test(dotenvText ?? "");
}

/** What the install does for `nodeVersion` and `env`. */
export function plan(nodeVersion, env) {
  if (env.BLUEPRINT_SKIP_MAIL_INSTALL === "1") return { action: "skip", reason: "BLUEPRINT_SKIP_MAIL_INSTALL=1" };
  const base = ["ci", "--prefix", PREFIX, "--no-audit", "--no-fund"];
  if (fullTreeSupported(nodeVersion)) return { action: "install", tree: "full", args: base };
  return {
    action: "install",
    tree: "runtime",
    args: [...base, "--omit=dev", "--engine-strict=false"],
    reason: `Node ${nodeVersion} is below ${FLOOR}: installing only the bundled runtime packages; the Mail tests need a newer Node`,
  };
}

function readDotenv() {
  const file = path.join(root, ".env");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

function main(argv) {
  const dryRun = argv.includes("--dry-run");
  const override = argv.find((a) => a.startsWith("--node-version="))?.split("=")[1];
  if (override && !dryRun) throw new Error("--node-version is for --dry-run only");
  const nodeVersion = override ?? process.versions.node;
  const decided = plan(nodeVersion, process.env);
  const configured = mailConfigured(process.env, readDotenv());
  if (dryRun) {
    console.log(JSON.stringify({ nodeVersion, mailConfigured: configured, ...decided }));
    return 0;
  }
  if (decided.action === "skip") {
    console.log(`Blueprint Mail functions not installed (${decided.reason}).`);
    return 0;
  }
  if (decided.reason) console.warn(`Blueprint Mail: ${decided.reason}.`);
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const run = spawnSync(npm, decided.args, { cwd: root, stdio: "inherit" });
  if (run.status === 0) return 0;
  const why = run.error ? run.error.message : `npm exited with ${run.status}`;
  if (!configured) {
    console.warn(`Blueprint Mail functions could not be installed (${why}). No MAIL_* setting is present, so the install continues; run "npm ci --prefix ${PREFIX}" before configuring Mail.`);
    return 0;
  }
  console.error(`Blueprint Mail is configured but its functions could not be installed (${why}). Synthesis bundles them; fix the install and run "npm ci --prefix ${PREFIX}".`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
