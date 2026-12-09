import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsx = path.join(pkg, "node_modules", ".bin", "tsx");

/** Starts `npm run dev`'s entry point with `env`; every case here must stop on its own, before listening. */
function startDevServer(env: Record<string, string>) {
  const run = spawnSync(tsx, ["src/local/dev-server.ts"], { cwd: pkg, env: { ...process.env, PORT: "0", ...env }, encoding: "utf8", timeout: 20_000 });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

function directoryWithAFile(): { dir: string; file: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "bp-mail-devdir-"));
  const file = path.join(dir, "keep-me.txt");
  writeFileSync(file, "someone else's file");
  return { dir, file };
}

describe("the dev server's data directory", () => {
  it("is left untouched when the configuration is invalid", () => {
    const { dir, file } = directoryWithAFile();
    const run = startDevServer({ MAIL_DEV_DATA_DIR: dir, MAIL_STORE: "not-a-store" });
    expect(run.status).not.toBe(0);
    expect(run.output).toMatch(/MAIL_STORE must be/);
    expect(readFileSync(file, "utf8")).toBe("someone else's file");
  });

  it("is never emptied when the dev server did not create it", () => {
    const { dir, file } = directoryWithAFile();
    const run = startDevServer({ MAIL_DEV_DATA_DIR: dir, MAIL_STORE: "memory" });
    expect(run.status).not.toBe(0);
    expect(run.output).toMatch(/was not created by the dev server/);
    expect(readFileSync(file, "utf8")).toBe("someone else's file");
  });
});

describe("resetDevDataDir", () => {
  const load = () => import("../src/local/data-dir.js");

  it("creates a new directory with its marker, and empties it on the next start", async () => {
    const { resetDevDataDir, DEV_DATA_MARKER } = await load();
    const dir = path.join(mkdtempSync(path.join(tmpdir(), "bp-mail-devdir-")), "data");
    resetDevDataDir(dir);
    expect(existsSync(path.join(dir, DEV_DATA_MARKER))).toBe(true);
    mkdirSync(path.join(dir, "outbox"));
    writeFileSync(path.join(dir, "outbox", "a.eml"), "x");
    resetDevDataDir(dir);
    expect(existsSync(path.join(dir, "outbox"))).toBe(false);
    expect(existsSync(path.join(dir, DEV_DATA_MARKER))).toBe(true);
  });

  it("refuses an unmarked directory even when it holds only folders named blobs and outbox", async () => {
    const { resetDevDataDir } = await load();
    const dir = mkdtempSync(path.join(tmpdir(), "bp-mail-devdir-"));
    mkdirSync(path.join(dir, "blobs"));
    mkdirSync(path.join(dir, "outbox"));
    writeFileSync(path.join(dir, "outbox", "a.eml"), "x");
    expect(() => resetDevDataDir(dir)).toThrow(/not created by the dev server/);
    expect(readFileSync(path.join(dir, "outbox", "a.eml"), "utf8")).toBe("x");
  });

  it("refuses a marker copied from another directory, and a file that only has the marker's name", async () => {
    const { resetDevDataDir, DEV_DATA_MARKER } = await load();
    const own = path.join(mkdtempSync(path.join(tmpdir(), "bp-mail-devdir-")), "data");
    resetDevDataDir(own);
    const { dir, file } = directoryWithAFile();
    writeFileSync(path.join(dir, DEV_DATA_MARKER), readFileSync(path.join(own, DEV_DATA_MARKER)));
    expect(() => resetDevDataDir(dir)).toThrow(/not created by the dev server/);
    writeFileSync(path.join(dir, DEV_DATA_MARKER), "Blueprint Mail dev server data. Emptied on every start.\n");
    expect(() => resetDevDataDir(dir)).toThrow(/not created by the dev server/);
    expect(readFileSync(file, "utf8")).toBe("someone else's file");
  });

  it("adopts an existing empty directory", async () => {
    const { resetDevDataDir, DEV_DATA_MARKER } = await load();
    const dir = mkdtempSync(path.join(tmpdir(), "bp-mail-devdir-"));
    resetDevDataDir(dir);
    expect(existsSync(path.join(dir, DEV_DATA_MARKER))).toBe(true);
  });

  it("refuses the filesystem root, a file and an unmarked directory with content", async () => {
    const { resetDevDataDir } = await load();
    expect(() => resetDevDataDir(path.parse(process.cwd()).root)).toThrow(/not created by the dev server|refuse/i);
    const { dir, file } = directoryWithAFile();
    expect(() => resetDevDataDir(file)).toThrow(/not a directory/);
    expect(() => resetDevDataDir(dir)).toThrow(/not created by the dev server/);
    expect(readFileSync(file, "utf8")).toBe("someone else's file");
  });
});
