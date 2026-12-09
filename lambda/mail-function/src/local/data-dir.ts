import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Written into every data directory the dev server creates or adopts; only such a directory is ever emptied. */
export const DEV_DATA_MARKER = ".blueprint-mail-dev-data";
const MARKER_HEADER = "Blueprint Mail dev server data. Emptied on every start.";
const TOKEN = /^token: [0-9a-f]{32}$/;

function markerText(realDir: string): string {
  return `${MARKER_HEADER}\ndir: ${realDir}\ntoken: ${randomBytes(16).toString("hex")}\n`;
}

/**
 * Whether `realDir` holds a marker this tool wrote for it: a regular file in the marker's format that
 * names this directory's real path. A marker copied or moved from another directory, a symlink, or a
 * file that merely has the marker's name does not count.
 */
function hasOwnMarker(realDir: string): boolean {
  const file = path.join(realDir, DEV_DATA_MARKER);
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 4096) return false;
    const [header, dir, token, rest] = readFileSync(file, "utf8").split("\n");
    return header === MARKER_HEADER && dir === `dir: ${realDir}` && TOKEN.test(token ?? "") && rest === "";
  } catch {
    return false;
  }
}

/**
 * Prepares the dev server's data directory (MAIL_DEV_DATA_DIR) for a fresh start: creates it with its
 * marker if missing, adopts it if empty, and empties it only when it carries a marker this tool wrote
 * for that directory. Anything else (a repository, a home directory, a directory without the marker
 * or with one copied from elsewhere, a symlink or a file) is refused with an error and left as it was.
 */
export function resetDevDataDir(dir: string): void {
  const target = path.resolve(dir);
  let entries: string[] | undefined;
  try {
    const info = lstatSync(target);
    if (info.isSymbolicLink()) throw new Error(`MAIL_DEV_DATA_DIR ${target} is a symbolic link; refusing to use it. Point it at a directory.`);
    if (!info.isDirectory()) throw new Error(`MAIL_DEV_DATA_DIR ${target} is not a directory.`);
    entries = readdirSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (entries === undefined) mkdirSync(target, { recursive: true });
  const real = realpathSync(target);
  if (entries !== undefined && entries.length > 0) {
    if (!hasOwnMarker(real)) {
      throw new Error(
        `MAIL_DEV_DATA_DIR ${target} was not created by the dev server and is not empty, so it will not be emptied. Choose a new or empty directory, or delete this one yourself.`,
      );
    }
    for (const entry of entries) if (entry !== DEV_DATA_MARKER) rmSync(path.join(real, entry), { recursive: true, force: true });
  }
  writeFileSync(path.join(real, DEV_DATA_MARKER), markerText(real));
}
