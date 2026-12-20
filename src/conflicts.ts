import type { PrRecord } from "./collector.ts";

/**
 * - `same-function`: strong. Two or more PRs change the same function in the same file.
 * - `dependency`: two or more PRs touch the same package in a package file.
 * - `same-file`: weak. PRs edit the same file but not the same function.
 */
export type ConflictKind = "same-function" | "dependency" | "same-file";

export interface Conflict {
  kind: ConflictKind;
  /** What the PRs share: `file::function`, a file path, or a package name. */
  subject: string;
  /** PR numbers in the order to review them. */
  reviewOrder: number[];
  /** One line: who clashes, who to review first, and why. */
  reason: string;
}

const KIND_RANK: Record<ConflictKind, number> = { "same-function": 0, dependency: 1, "same-file": 2 };

// Lock files change whenever any dependency changes, so overlap in them says nothing.
const IGNORED_FILES = new Set(["uv.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "poetry.lock"]);

interface PrInfo {
  number: number;
  /** Lines added plus lines removed. */
  size: number;
  /** True when the function list may be missing: the diff was refused or the file list was capped. */
  incomplete: boolean;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function refs(numbers: readonly number[]): string {
  return numbers.map((number) => `#${number}`).join(", ");
}

/** Smaller PR first, because it is quicker to review and the larger ones rebase on it; equal sizes: older first. */
function orderForReview(numbers: Iterable<number>, info: ReadonlyMap<number, PrInfo>): number[] {
  const size = (number: number) => info.get(number)?.size ?? 0;
  return [...numbers].sort((a, b) => size(a) - size(b) || a - b);
}

function whyFirst(order: readonly number[], info: ReadonlyMap<number, PrInfo>): string {
  const first = info.get(order[0] as number)?.size ?? 0;
  const next = info.get(order[1] as number)?.size ?? 0;
  return first < next ? `smallest, ${first} changed lines vs ${next}` : `same size as the next, ${first} changed lines, and older`;
}

function build(
  kind: ConflictKind,
  subject: string,
  what: (sorted: readonly number[]) => string,
  numbers: Iterable<number>,
  info: ReadonlyMap<number, PrInfo>,
): Conflict {
  const reviewOrder = orderForReview(numbers, info);
  const sorted = [...reviewOrder].sort((a, b) => a - b);
  const reason = `${what(sorted)}; review #${reviewOrder[0]} first (${whyFirst(reviewOrder, info)}), then ${refs(reviewOrder.slice(1))}`;
  return { kind, subject, reviewOrder, reason };
}

/** PRs in one file that have at least one other PR with no function in common with them. */
function differingPrs(perPr: ReadonlyMap<number, ReadonlySet<string>>): number[] {
  const entries = [...perPr];
  return entries
    .filter(([a, mine]) =>
      entries.some(([b, theirs]) => b !== a && ![...mine].some((name) => theirs.has(name))),
    )
    .map(([number]) => number);
}

/**
 * Find PRs that get in each other's way, from the Collector's saved data alone. Plain code, no model.
 * The result is sorted: same-function first, then dependency, then same-file; larger groups first.
 */
export function detectConflicts(prs: readonly PrRecord[]): Conflict[] {
  const info = new Map<number, PrInfo>();
  const byFunction = new Map<string, { file: string; name: string; prs: Set<number> }>();
  const byFile = new Map<string, Map<number, Set<string>>>();
  const byDependency = new Map<string, { name: string; prs: Set<number>; files: Set<string> }>();

  for (const pr of prs) {
    const size = pr.files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
    info.set(pr.number, { number: pr.number, size, incomplete: pr.changedFunctionsError !== undefined || pr.filesMayBeTruncated });

    for (const file of pr.files) {
      if (IGNORED_FILES.has(baseName(file.path))) continue;
      const perPr = byFile.get(file.path) ?? new Map<number, Set<string>>();
      const names = perPr.get(pr.number) ?? new Set<string>();
      for (const name of file.functions) {
        names.add(name);
        const key = `${file.path}\0${name}`;
        const group = byFunction.get(key) ?? { file: file.path, name, prs: new Set<number>() };
        group.prs.add(pr.number);
        byFunction.set(key, group);
      }
      perPr.set(pr.number, names);
      byFile.set(file.path, perPr);
    }

    for (const change of pr.dependencyChanges ?? []) {
      const group = byDependency.get(change.name) ?? { name: change.name, prs: new Set<number>(), files: new Set<string>() };
      group.prs.add(pr.number);
      group.files.add(change.file);
      byDependency.set(change.name, group);
    }
  }

  const found: Conflict[] = [];

  for (const group of byFunction.values()) {
    if (group.prs.size < 2) continue;
    found.push(
      build("same-function", `${group.file}::${group.name}`, (sorted) => `${refs(sorted)} all change ${group.name} in ${group.file}`, group.prs, info),
    );
  }

  for (const group of byDependency.values()) {
    if (group.prs.size < 2) continue;
    const files = [...group.files].sort((a, b) => a.localeCompare(b)).join(", ");
    found.push(build("dependency", group.name, (sorted) => `${refs(sorted)} all change the dependency ${group.name} (${files})`, group.prs, info));
  }

  for (const [file, perPr] of byFile) {
    const overlapping = differingPrs(perPr);
    if (overlapping.length < 2) continue;
    const missing = overlapping.filter((number) => info.get(number)?.incomplete).sort((a, b) => a - b);
    const note = missing.length > 0 ? ` (function data incomplete for ${refs(missing)})` : "";
    found.push(
      build("same-file", file, (sorted) => `${refs(sorted)} all edit ${file} in different functions${note}`, overlapping, info),
    );
  }

  return found.sort(
    (a, b) =>
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      b.reviewOrder.length - a.reviewOrder.length ||
      a.subject.localeCompare(b.subject),
  );
}

/** PRs whose function list may be incomplete, so conflicts involving them can be missed. */
export function incompletePrs(prs: readonly PrRecord[]): number[] {
  return prs
    .filter((pr) => pr.changedFunctionsError !== undefined || pr.filesMayBeTruncated)
    .map((pr) => pr.number)
    .sort((a, b) => a - b);
}
