import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

/**
 * The root postinstall (scripts/install-mail-function.mjs) must not break an install that does not
 * need Blueprint Mail: not on Node 20 with engine-strict, and not when Mail is unconfigured.
 * Checked through the script's --dry-run, which decides without installing anything.
 */
const root = path.join(__dirname, "..");
const script = path.join(root, "scripts", "install-mail-function.mjs");

function dryRun(nodeVersion: string, env: Record<string, string> = {}) {
  // No inherited MAIL_* or skip variable, so each case states its own configuration.
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("MAIL_") && k !== "BLUEPRINT_SKIP_MAIL_INSTALL"),
  ) as Record<string, string>;
  const run = spawnSync(process.execPath, [script, "--dry-run", `--node-version=${nodeVersion}`], {
    cwd: root,
    env: { ...base, npm_config_engine_strict: "true", ...env },
    encoding: "utf8",
  });
  expect(run.status).toBe(0);
  return JSON.parse(run.stdout);
}

describe("root postinstall", () => {
  test("package.json runs the install script, not a bare nested npm ci", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    expect(pkg.scripts.postinstall).toBe("node scripts/install-mail-function.mjs");
  });

  test.each(["22.12.0", "22.20.1", "24.0.0", "26.13.0"])("Node %s installs the full locked tree under the caller's engine settings", (v) => {
    const out = dryRun(v);
    expect(out).toMatchObject({ action: "install", tree: "full", args: ["ci", "--prefix", "lambda/mail-function", "--no-audit", "--no-fund"] });
  });

  test.each(["20.19.0", "22.11.0", "23.6.0", "25.1.0"])("Node %s installs only the bundled runtime packages, with engine checks off for them", (v) => {
    const out = dryRun(v);
    expect(out.tree).toBe("runtime");
    expect(out.args).toEqual(expect.arrayContaining(["--omit=dev", "--engine-strict=false"]));
  });

  test("BLUEPRINT_SKIP_MAIL_INSTALL=1 skips it", () => {
    expect(dryRun("26.13.0", { BLUEPRINT_SKIP_MAIL_INSTALL: "1" }).action).toBe("skip");
  });

  test("Mail counts as configured from any MAIL_* variable, so only then does an install failure fail the root install", () => {
    expect(dryRun("26.13.0").mailConfigured).toBe(fs.existsSync(path.join(root, ".env")) && /^\s*(?:export\s+)?MAIL_[A-Z0-9_]*\s*=\s*\S/m.test(fs.readFileSync(path.join(root, ".env"), "utf8")));
    expect(dryRun("26.13.0", { MAIL_WEB_BASE_URL: "https://mail.example.org" }).mailConfigured).toBe(true);
  });

  test("--node-version is refused outside a dry run", () => {
    const run = spawnSync(process.execPath, [script, "--node-version=20.0.0"], { cwd: root, encoding: "utf8" });
    expect(run.status).not.toBe(0);
  });
});
