import type { PrRecord } from "./collector.ts";
import type { Conflict, ConflictKind } from "./conflicts.ts";
import { REVIEWER_ROLES, type Finding, type FindingKind, type ReviewerRole, type Severity } from "./review.ts";
import type { ReviewRecord } from "./reviewer.ts";

/**
 * The Judge's rules. Plain code, no model: a finding is kept only when the line it quotes really is in the saved diff,
 * duplicates are merged, and each PR gets one verdict from what survived, from the conflicts and from what was not reviewed.
 */

export type Verdict = "ok" | "needs-look" | "blocking";

/** `reviewed`: the reviewer's review is saved and usable. `failed`: its review is saved as an error. `not-run`: no review is saved. */
export type ReviewState = "reviewed" | "failed" | "not-run";

// ---- Checking a quote against the saved diff -------------------------------------------------------------------

export interface QuoteMatch {
  /** The file of the diff the quoted line is in. */
  file: string;
  /** 1-based line number in the saved diff text. */
  diffLine: number;
}

interface DiffRow {
  text: string;
  no: number;
}

/** Added and context lines of one hunk with no removed line between them, so only truly adjacent lines are joined. */
interface DiffRun {
  file: string;
  rows: DiffRow[];
}

export interface DiffIndex {
  runs: DiffRun[];
}

/** A quote shorter than this must be a whole line; a longer one may be a part of a line, or several lines in a row. */
const MIN_FRAGMENT = 12;
const MAX_MATCHES = 20;

/** Control characters become spaces, runs of spaces become one, ends are trimmed: the same cleaning the reviewers apply to a quote. */
export function normalizeLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/ {2,}/g, " ").trim();
}

/** `a/x`, `b/x` and `./x` are the same file as `x`. */
function barePath(path: string): string {
  return path.trim().replace(/^(?:\.\/|a\/|b\/)/, "");
}

function pathFromGitHeader(row: string): string {
  const at = row.lastIndexOf(" b/");
  return at >= 0 ? row.slice(at + 3) : "";
}

/** Read the lines a reviewer may quote: added and context lines inside hunks. Removed lines and file headers are not code the PR leaves behind. */
export function indexDiff(diff: string): DiffIndex {
  const runs: DiffRun[] = [];
  let file = "";
  let inHunk = false;
  let run: DiffRun | undefined;
  const flush = () => {
    if (run !== undefined && run.rows.length > 0) runs.push(run);
    run = undefined;
  };
  diff.split("\n").forEach((row, index) => {
    if (row.startsWith("diff --git ")) {
      flush();
      inHunk = false;
      file = pathFromGitHeader(row);
      return;
    }
    if (row.startsWith("@@")) {
      flush();
      inHunk = true;
      run = { file, rows: [] };
      return;
    }
    if (!inHunk) {
      // File headers: `+++ b/path` names the new file (`/dev/null` for a deletion keeps the name from the git header).
      if (row.startsWith("+++ ")) {
        const name = (row.slice(4).split("\t")[0] ?? "").trim();
        if (name !== "" && name !== "/dev/null") file = barePath(name);
      }
      return;
    }
    const mark = row[0];
    if (mark === "-") {
      flush();
      run = { file, rows: [] };
    } else if (mark === "+" || mark === " ") {
      const text = normalizeLine(row.slice(1));
      if (text !== "") (run ??= { file, rows: [] }).rows.push({ text, no: index + 1 });
    }
    // `\ No newline at end of file` and stripped blank context lines change nothing.
  });
  flush();
  return { runs };
}

function lineAt(rows: readonly DiffRow[], offset: number): DiffRow | undefined {
  let start = 0;
  for (const row of rows) {
    if (offset < start + row.text.length + 1) return row;
    start += row.text.length + 1;
  }
  return undefined;
}

/**
 * Every place the quote is in the diff. A quote matches when it is a whole added or context line, or, if it has at least
 * 12 characters, when it is part of a line or runs over several lines in a row. A leading `+` the reviewer copied along is ignored.
 */
export function findQuote(index: DiffIndex, quote: string): QuoteMatch[] {
  const whole = normalizeLine(quote);
  if (whole === "") return [];
  const withoutPlus = whole.startsWith("+") ? normalizeLine(whole.slice(1)) : "";
  for (const candidate of withoutPlus === "" ? [whole] : [whole, withoutPlus]) {
    const found: QuoteMatch[] = [];
    for (const run of index.runs) {
      let row = run.rows.find((item) => item.text === candidate);
      if (row === undefined && candidate.length >= MIN_FRAGMENT) {
        const joined = run.rows.map((item) => item.text).join(" ");
        const at = joined.indexOf(candidate);
        if (at >= 0) row = lineAt(run.rows, at);
      }
      if (row !== undefined) {
        const hit: QuoteMatch = { file: run.file, diffLine: row.no };
        if (!found.some((item) => item.file === hit.file && item.diffLine === hit.diffLine)) found.push(hit);
      }
      if (found.length >= MAX_MATCHES) break;
    }
    if (found.length > 0) return found;
  }
  return [];
}

// ---- Verdicts --------------------------------------------------------------------------------------------------

export interface FindingEvidence {
  /** The quoted line, as the reviewer wrote it. */
  quote: string;
  /** The file of the diff where the quote was found. */
  foundIn: string;
  /** 1-based line number of the quote in `diffs/<pr>.diff`. */
  diffLine: number;
  /** False when the quote is real but sits in another file than the one the finding names. */
  inNamedFile: boolean;
}

/** One finding that survived, possibly merged from several reviewers' duplicates. */
export interface JudgedFinding {
  id: string;
  /** Ids of every finding merged into this one. */
  ids: string[];
  reviewers: ReviewerRole[];
  kind: FindingKind;
  file: string;
  line?: number;
  /** The Judge's severity. */
  severity: Severity;
  /** The highest severity a reviewer gave it, before the Judge's rules. */
  reviewerSeverity: Severity;
  title: string;
  detail: string;
  fix?: string;
  mechanicalFix?: boolean;
  evidence: FindingEvidence;
}

export type DropReason = "quote-not-in-diff" | "no-saved-diff" | "no-quote";

export interface DroppedFinding {
  id: string;
  reviewer: ReviewerRole;
  kind: FindingKind;
  file: string;
  severity: Severity;
  title: string;
  reason: DropReason;
  detail: string;
}

export interface PrConflict {
  kind: ConflictKind;
  subject: string;
  /** The other PRs in the clash. */
  with: number[];
  /** All PRs of the clash in the order to review them. */
  reviewOrder: number[];
  reason: string;
}

export interface PrVerdict {
  pr: number;
  title: string;
  url: string;
  verdict: Verdict;
  /** One line. */
  reason: string;
  /** Every reason, the one in `reason` first. */
  reasons: string[];
  findings: JudgedFinding[];
  dropped: DroppedFinding[];
  conflicts: PrConflict[];
  coverage: Record<ReviewerRole, ReviewState>;
  /** True when a reviewer saw only the start of the diff. */
  diffTruncated: boolean;
  /** Things the reader should know that do not change the verdict. */
  notes: string[];
}

export interface JudgeInput {
  pr: PrRecord;
  /** The saved review records of this PR, one per reviewer at most. */
  reviews: readonly ReviewRecord[];
  /** The saved diff the reviewers saw; undefined when no diff was saved. */
  diff: string | undefined;
  /** The conflicts that involve this PR. */
  conflicts: readonly Conflict[];
}

const SEVERITY_RANK: Record<Severity, number> = { blocker: 0, major: 1, minor: 2 };

// Observability and missing-test findings never block a PR on their own, whatever the reviewer called them.
const SEVERITY_CAP: Partial<Record<FindingKind, Severity>> = { observability: "major", "missing-test": "major" };

function capSeverity(kind: FindingKind, severity: Severity): Severity {
  const cap = SEVERITY_CAP[kind];
  return cap !== undefined && SEVERITY_RANK[severity] < SEVERITY_RANK[cap] ? cap : severity;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function refs(numbers: readonly number[]): string {
  return numbers.map((number) => `#${number}`).join(", ");
}

function isUsableFinding(value: unknown): value is Finding {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === "string" && typeof item.file === "string" && typeof item.title === "string" && typeof item.detail === "string";
}

interface Backed {
  finding: Finding;
  evidence: FindingEvidence;
}

function backedBy(index: DiffIndex, finding: Finding): Backed | DroppedFinding {
  const base = { id: finding.id, reviewer: finding.reviewer, kind: finding.kind, file: finding.file, severity: finding.severity, title: finding.title };
  if (typeof finding.evidence !== "string" || normalizeLine(finding.evidence) === "") {
    return { ...base, reason: "no-quote", detail: "The finding quotes no line." };
  }
  const matches = findQuote(index, finding.evidence);
  const named = barePath(finding.file);
  const best = matches.find((match) => match.file === named) ?? matches[0];
  if (best === undefined) {
    return { ...base, reason: "quote-not-in-diff", detail: "The quoted line is not an added or context line of the saved diff." };
  }
  return { finding, evidence: { quote: finding.evidence, foundIn: best.file, diffLine: best.diffLine, inNamedFile: best.file === named } };
}

function isBacked(value: Backed | DroppedFinding): value is Backed {
  return "evidence" in value && typeof value.evidence === "object";
}

/** Findings that quote the same line in the same file are one finding. The highest severity wins; ties keep the first reviewer's words. */
function mergeBacked(backed: readonly Backed[]): JudgedFinding[] {
  const merged = new Map<string, JudgedFinding>();
  for (const { finding, evidence } of backed) {
    const key = `${barePath(finding.file)}\u0000${normalizeLine(finding.evidence)}`;
    const severity = capSeverity(finding.kind, finding.severity);
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, {
        id: finding.id,
        ids: [finding.id],
        reviewers: [finding.reviewer],
        kind: finding.kind,
        file: finding.file,
        ...(finding.line === undefined ? {} : { line: finding.line }),
        severity,
        reviewerSeverity: finding.severity,
        title: finding.title,
        detail: finding.detail,
        ...(finding.fix === undefined ? {} : { fix: finding.fix }),
        ...(finding.mechanicalFix === true ? { mechanicalFix: true } : {}),
        evidence,
      });
      continue;
    }
    existing.ids.push(finding.id);
    if (!existing.reviewers.includes(finding.reviewer)) existing.reviewers.push(finding.reviewer);
    if (SEVERITY_RANK[finding.severity] < SEVERITY_RANK[existing.reviewerSeverity]) existing.reviewerSeverity = finding.severity;
    if (SEVERITY_RANK[severity] < SEVERITY_RANK[existing.severity]) {
      existing.severity = severity;
      existing.kind = finding.kind;
      existing.title = finding.title;
      existing.detail = finding.detail;
    }
    if (existing.line === undefined && finding.line !== undefined) existing.line = finding.line;
    if (existing.fix === undefined && finding.fix !== undefined) existing.fix = finding.fix;
    // A fix is mechanical only if every reviewer who proposed one says so.
    if (existing.mechanicalFix === true && finding.mechanicalFix !== true) delete existing.mechanicalFix;
  }
  return [...merged.values()].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      a.file.localeCompare(b.file) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.id.localeCompare(b.id),
  );
}

function prConflicts(pr: number, conflicts: readonly Conflict[]): PrConflict[] {
  return conflicts
    .filter((conflict) => conflict.reviewOrder.includes(pr))
    .map((conflict) => ({
      kind: conflict.kind,
      subject: conflict.subject,
      with: conflict.reviewOrder.filter((other) => other !== pr),
      reviewOrder: [...conflict.reviewOrder],
      reason: conflict.reason,
    }));
}

/** Give one PR its verdict. Pure: the same input always gives the same answer. */
export function judgePr(input: JudgeInput): PrVerdict {
  const { pr } = input;
  const index = input.diff === undefined ? undefined : indexDiff(input.diff);
  const coverage = {} as Record<ReviewerRole, ReviewState>;
  const backed: Backed[] = [];
  const dropped: DroppedFinding[] = [];
  let diffTruncated = false;

  for (const role of REVIEWER_ROLES) {
    const review = input.reviews.find((item) => item.reviewer === role);
    if (review === undefined) {
      coverage[role] = "not-run";
      continue;
    }
    coverage[role] = review.status === "ok" ? "reviewed" : "failed";
    if (review.status !== "ok") continue;
    if (review.diffTruncated) diffTruncated = true;
    for (const finding of Array.isArray(review.findings) ? review.findings : []) {
      if (!isUsableFinding(finding)) continue;
      if (index === undefined) {
        dropped.push({
          id: finding.id,
          reviewer: role,
          kind: finding.kind,
          file: finding.file,
          severity: finding.severity,
          title: finding.title,
          reason: "no-saved-diff",
          detail: "No diff is saved for this PR, so the quote cannot be checked.",
        });
        continue;
      }
      const result = backedBy(index, finding);
      if (isBacked(result)) backed.push(result);
      else dropped.push(result);
    }
  }

  const findings = mergeBacked(backed);
  const conflicts = prConflicts(pr.number, input.conflicts);
  const blockers = findings.filter((finding) => finding.severity === "blocker");
  const majors = findings.filter((finding) => finding.severity === "major");
  const minors = findings.filter((finding) => finding.severity === "minor");
  const clashes = conflicts.filter((conflict) => conflict.kind !== "same-file");

  const gaps: string[] = [];
  const missing = REVIEWER_ROLES.filter((role) => coverage[role] === "not-run");
  const failed = REVIEWER_ROLES.filter((role) => coverage[role] === "failed");
  if (missing.length === REVIEWER_ROLES.length) gaps.push("not reviewed: no reviewer has a review saved for this PR");
  else if (missing.length > 0) gaps.push(`not reviewed by ${missing.join(" and ")}`);
  if (failed.length > 0) gaps.push(`the ${failed.join(" and ")} review failed, so that part is unchecked`);
  if (diffTruncated) gaps.push("a reviewer saw only the start of the diff, which was cut at the size limit");

  const reasons: string[] = [];
  if (blockers.length > 0) reasons.push(`${plural(blockers.length, "blocker finding")} backed by a quoted diff line: ${blockers[0]?.title ?? ""}`);
  if (majors.length > 0) reasons.push(`${plural(majors.length, "major finding")} backed by a quoted diff line: ${majors[0]?.title ?? ""}`);
  for (const conflict of clashes) reasons.push(`${conflict.kind} conflict with ${refs(conflict.with)} on ${conflict.subject}`);
  reasons.push(...gaps);

  let verdict: Verdict = "ok";
  if (blockers.length > 0) verdict = "blocking";
  else if (reasons.length > 0) verdict = "needs-look";

  if (verdict === "ok") {
    if (minors.length > 0) reasons.push(`only minor findings (${minors.length}), none blocking`);
    else if (dropped.length > 0) reasons.push(`nothing is backed by the diff (${plural(dropped.length, "reviewer claim")} dropped)`);
    else reasons.push("both reviewers found nothing");
  }

  const notes: string[] = [];
  for (const conflict of conflicts.filter((item) => item.kind === "same-file")) {
    notes.push(`edits the same file as ${refs(conflict.with)} (${conflict.subject}); weak overlap, not counted against the PR`);
  }
  if (input.pr.filesMayBeTruncated) notes.push("the file list hit GitHub's 100-file cap, so some files may be missing from the data");
  if (input.pr.changedFunctionsError !== undefined) notes.push("the diff could not be fetched when the PR was collected, so its changed functions are unknown");
  for (const item of findings.filter((finding) => !finding.evidence.inNamedFile)) {
    notes.push(`finding "${item.title}" names ${item.file} but its quote is in ${item.evidence.foundIn}`);
  }

  return {
    pr: pr.number,
    title: pr.title,
    url: pr.url,
    verdict,
    reason: reasons[0] ?? "",
    reasons,
    findings,
    dropped,
    conflicts,
    coverage,
    diffTruncated,
    notes,
  };
}
