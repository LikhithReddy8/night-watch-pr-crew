import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

/** A path that would leave the folder it must stay in. */
export class PathEscapeError extends Error {
  override readonly name = "PathEscapeError";
}

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * The real path of `path` with every symlink resolved. The part that does not exist yet is appended as is,
 * so this also works for a file that is about to be created. A link that points nowhere is refused.
 */
function canonicalize(path: string): string {
  let existing = path;
  const missing: string[] = [];
  while (lstatSync(existing, { throwIfNoEntry: false }) === undefined) {
    const parent = dirname(existing);
    if (parent === existing) break;
    missing.unshift(basename(existing));
    existing = parent;
  }
  let real: string;
  try {
    real = realpathSync(existing);
  } catch {
    throw new PathEscapeError("A path in the data folders is a link that points nowhere.");
  }
  return missing.length > 0 ? join(real, ...missing) : real;
}

/**
 * Resolve `relative` against `base` and refuse the result unless its canonical path is inside `base`'s canonical path.
 * Order: resolve, canonicalize, then check, then use. Handles `..`, absolute paths, symlinks and `base-evil` siblings.
 */
export function resolveInside(base: string, relative: string): string {
  if (relative.includes("\0")) throw new PathEscapeError("A path contains a NUL byte.");
  const lexicalBase = resolve(base);
  const target = resolve(lexicalBase, relative);
  // First a plain text check, so no disk call below ever sees a path outside the folder; then the symlink-proof check.
  if (!isInside(lexicalBase, target)) {
    throw new PathEscapeError(`Path ${JSON.stringify(relative)} is outside the allowed folder.`);
  }
  const realBase = canonicalize(lexicalBase);
  if (!isInside(realBase, canonicalize(target))) {
    throw new PathEscapeError(`Path ${JSON.stringify(relative)} is outside the allowed folder.`);
  }
  return target;
}

/**
 * A folder the program may read and write, and nothing outside it. Every method checks its path against the
 * folder right before it touches the disk.
 */
export class SafeRoot {
  readonly root: string;

  private constructor(root: string) {
    this.root = root;
  }

  /** Create the folder if needed and return a handle for it. */
  static open(dir: string): SafeRoot {
    const root = resolve(dir);
    mkdirSync(root, { recursive: true });
    return new SafeRoot(root);
  }

  path(relative: string): string {
    return resolveInside(this.root, relative);
  }

  exists(relative: string): boolean {
    return lstatSync(this.path(relative), { throwIfNoEntry: false }) !== undefined;
  }

  mkdir(relative: string): void {
    mkdirSync(this.path(relative), { recursive: true });
  }

  read(relative: string): string {
    return readFileSync(this.path(relative), "utf8");
  }

  /** Write through a temp file and a rename, so a kill during the write leaves the old file whole. */
  writeAtomic(relative: string, text: string): void {
    const file = this.path(relative);
    const temp = this.path(`${relative}.tmp`);
    writeFileSync(temp, text);
    renameSync(temp, file);
  }

  /** Delete one file. A file that is already gone is not an error. */
  remove(relative: string): void {
    rmSync(this.path(relative), { force: true });
  }

  append(relative: string, text: string): void {
    appendFileSync(this.path(relative), text);
  }
}
