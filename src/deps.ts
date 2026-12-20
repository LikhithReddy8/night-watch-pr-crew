/** One dependency a PR touches in a package file. */
export interface DependencyChange {
  file: string;
  /** Lower-case; for Python packages `-`, `_` and `.` are treated as the same character. */
  name: string;
}

type PackageFileKind = "pyproject" | "requirements" | "npm";

const NPM_SKIP = new Set([
  "name", "version", "description", "main", "module", "types", "type", "license", "author", "homepage",
  "private", "node", "npm", "pnpm", "yarn",
]);
const PYTHON_SKIP = new Set(["python", "requires-python", "version", "name"]);

// Each pattern starts with a letter and has one name class that excludes spaces, so none can backtrack badly.
const REQUIREMENTS_LINE = /^([A-Za-z][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(?:[<>=!~;@]|$)/;
const PYPROJECT_QUOTED = /^"([A-Za-z][A-Za-z0-9._-]*)(?:\[[^\]"]*\])?\s*(?:[<>=!~;@(]|")/;
const TOML_VERSION = /^([A-Za-z][A-Za-z0-9._-]*)\s*=\s*"[\^~<>=*]/;
const TOML_TABLE = /^([A-Za-z][A-Za-z0-9._-]*)\s*=\s*\{/;
const NPM_ENTRY = /^"(@?[A-Za-z][A-Za-z0-9._/-]*)"\s*:\s*"([^"]*)"/;

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function packageFileKind(path: string): PackageFileKind | undefined {
  const base = baseName(path);
  if (base === "pyproject.toml") return "pyproject";
  if (base === "package.json") return "npm";
  if (base.startsWith("requirements") && base.endsWith(".txt")) return "requirements";
  return undefined;
}

function looksLikeNpmVersion(value: string): boolean {
  if (/^[\^~<>=*\d]/.test(value)) return true;
  return ["latest", "workspace:", "npm:", "github:", "git+", "file:", "link:", "http"].some((start) => value.startsWith(start));
}

function npmName(text: string): string | undefined {
  const found = NPM_ENTRY.exec(text);
  const name = found?.[1];
  if (name === undefined || NPM_SKIP.has(name) || !looksLikeNpmVersion(found?.[2] ?? "")) return undefined;
  return name.toLowerCase();
}

function pythonName(kind: "pyproject" | "requirements", text: string): string | undefined {
  let name: string | undefined;
  if (kind === "requirements") {
    name = REQUIREMENTS_LINE.exec(text)?.[1];
  } else {
    name = PYPROJECT_QUOTED.exec(text)?.[1] ?? TOML_VERSION.exec(text)?.[1];
    const table = TOML_TABLE.exec(text)?.[1];
    if (name === undefined && table !== undefined && text.includes("version")) name = table;
  }
  if (name === undefined) return undefined;
  const normal = name.toLowerCase().replace(/[-_.]+/g, "-");
  return PYTHON_SKIP.has(normal) ? undefined : normal;
}

/**
 * Work out which dependencies a unified diff touches, from the added and removed lines of `pyproject.toml`,
 * `package.json` and `requirements*.txt` files. A version bump counts as touching the dependency.
 *
 * This is a heuristic on single lines: it does not read the surrounding section, so a quoted word on its own line in a
 * `pyproject.toml` list (such as a keyword) can be mistaken for a dependency. Lock files are ignored.
 */
export function parseChangedDependencies(diff: string): DependencyChange[] {
  const found: DependencyChange[] = [];
  const seen = new Set<string>();
  let file: string | undefined;
  let kind: PackageFileKind | undefined;
  let inHunk = false;

  for (const rawLine of diff.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith("diff --git ")) {
      file = /^diff --git a\/.+? b\/(.+)$/.exec(line)?.[1];
      kind = file === undefined ? undefined : packageFileKind(file);
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk || file === undefined || kind === undefined) continue;
    if (line[0] !== "+" && line[0] !== "-") continue;

    const text = line.slice(1).trim();
    const name = kind === "npm" ? npmName(text) : pythonName(kind, text);
    if (name === undefined || seen.has(`${file}\0${name}`)) continue;
    seen.add(`${file}\0${name}`);
    found.push({ file, name });
  }
  return found;
}
