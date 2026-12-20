export interface ChangedFile {
  file: string;
  /** Names of functions and classes whose lines this PR adds, removes or edits. */
  functions: string[];
}

interface Definition {
  name: string;
  indent: number;
}

// One pattern per language family: Python, classes, JS/TS, Rust, Go. Group 1 is the indent, group 2 the name.
const DEFINITION_PATTERNS: readonly RegExp[] = [
  /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/,
  /^(\s*)(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^(\s*)(?:export\s+)?(?:default\s+)?(?:async\s+)?function(?:\s*\*\s*|\s+)([A-Za-z_$][\w$]*)/,
  /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/,
  /^(\s*)func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
];

function matchDefinition(line: string): Definition | undefined {
  for (const pattern of DEFINITION_PATTERNS) {
    const found = pattern.exec(line);
    if (found?.[2] !== undefined) return { name: found[2], indent: (found[1] ?? "").replaceAll("\t", "    ").length };
  }
  return undefined;
}

function indentOf(line: string): number {
  return (/^\s*/.exec(line)?.[0] ?? "").replaceAll("\t", "    ").length;
}

/**
 * Work out which functions a unified diff touches, per file, from the diff text alone.
 *
 * This is a heuristic: it follows `def`/`class`/`function`/`fn`/`func` lines through each hunk, starting from the
 * function context git prints on the `@@` line, and leaves a function when a later line dedents past it. Changes
 * outside any function (imports, module constants) list no function.
 */
export function parseChangedFunctions(diff: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let current: { file: ChangedFile; seen: Set<string> } | undefined;
  let scope: Definition | undefined;
  let inHunk = false;

  const record = (name: string) => {
    if (current && !current.seen.has(name)) {
      current.seen.add(name);
      current.file.functions.push(name);
    }
  };

  for (const rawLine of diff.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith("diff --git ")) {
      const path = /^diff --git a\/.+? b\/(.+)$/.exec(line)?.[1] ?? line.slice("diff --git ".length);
      const file: ChangedFile = { file: path, functions: [] };
      files.push(file);
      current = { file, seen: new Set() };
      scope = undefined;
      inHunk = false;
      continue;
    }
    if (!current) continue;
    if (line.startsWith("@@")) {
      inHunk = true;
      const context = /^@@[^@]*@@\s?(.*)$/.exec(line)?.[1] ?? "";
      scope = matchDefinition(context);
      continue;
    }
    if (!inHunk || line === "" || line.startsWith("\\")) continue;

    const marker = line[0];
    const body = line.slice(1);
    const definition = matchDefinition(body);
    const changed = marker === "+" || marker === "-";

    if (definition) {
      if (changed) record(definition.name);
      if (marker !== "-") scope = definition;
      continue;
    }
    if (body.trim() === "") continue;
    // A line at or left of the function's own indent ends it, except a signature's closing bracket.
    if (marker !== "-" && scope && indentOf(body) <= scope.indent && !/^\s*[)\]]/.test(body)) {
      scope = undefined;
    }
    if (changed && scope) record(scope.name);
  }
  return files;
}
