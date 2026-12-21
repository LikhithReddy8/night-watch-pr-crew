import type { ConflictsFile } from "./detector.ts";
import type { JudgeFile } from "./judge.ts";
import { normalizeLine, type PrVerdict, type Verdict } from "./judging.ts";

/**
 * What the morning report says, as plain data, and two renderers for it (Markdown and a self-contained HTML page).
 * Everything that came from GitHub or from a model (titles, file names, quotes, log text) is untrusted text: it is
 * cleaned to one line here and escaped by the renderers, so it can never become markup.
 */

export interface ReportInput {
  date: string;
  target: string;
  judge: JudgeFile;
  /** The Conflict Detector's file, when it exists. */
  conflicts?: ConflictsFile;
  /** Log lines about failures, from `logProblems`. */
  logProblems: readonly string[];
  /** Model spend of the night so far, when the reviewers saved it. */
  spentUsd?: number;
  maxSpendUsd?: number;
}

export interface ReportNote {
  text: string;
  /** Shown as code after the text. */
  code?: string;
}

export interface ReportItem {
  pr: number;
  title: string;
  /** Only an https link; anything else is left out. */
  url?: string;
  reason: string;
  notes: ReportNote[];
}

export interface ReportGroup {
  verdict: Verdict;
  heading: string;
  items: ReportItem[];
}

export interface ReportModel {
  date: string;
  target: string;
  summary: string;
  groups: ReportGroup[];
  conflicts: string[];
  problems: string[];
  notChecked: string[];
  footer: string[];
}

const MAX_TITLE = 160;
const MAX_REASON = 260;
const MAX_QUOTE = 140;
const MAX_NOTES_PER_PR = 3;
const MAX_CONFLICT_LINES = 10;
const MAX_LOG_PROBLEMS = 15;

function oneLine(text: unknown, max: number): string {
  const clean = normalizeLine(typeof text === "string" ? text : "");
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function plural(count: number, word: string, many = `${word}s`): string {
  return `${count} ${count === 1 ? word : many}`;
}

function refs(numbers: readonly number[]): string {
  return numbers.map((number) => `#${number}`).join(", ");
}

/** An https URL with no characters that could break out of a Markdown link or an HTML attribute. */
export function safeUrl(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return undefined;
    return parsed.href.replace(/[()'"<>\s]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
  } catch {
    return undefined;
  }
}

const PROBLEM_LINE = /\b(?:failed|failure|error|ended|refused|unavailable|not reviewed|skipped)\b|note:/i;
const LOG_PREFIX = /^\S+Z (\[[\w-]+\] .*)$/;

/** The lines of the night's run log that describe something going wrong, without their timestamps. */
export function logProblems(log: string): string[] {
  const found: string[] = [];
  for (const row of log.split("\n")) {
    const match = LOG_PREFIX.exec(row);
    const text = match?.[1];
    if (text !== undefined && PROBLEM_LINE.test(text) && !found.includes(text)) found.push(text);
  }
  if (found.length <= MAX_LOG_PROBLEMS) return found;
  return [...found.slice(0, MAX_LOG_PROBLEMS), `…and ${found.length - MAX_LOG_PROBLEMS} more problem lines in the run log`];
}

const GROUPS: readonly { verdict: Verdict; heading: string }[] = [
  { verdict: "blocking", heading: "Blocking" },
  { verdict: "needs-look", heading: "Needs a look" },
  { verdict: "ok", heading: "OK" },
];

function itemFor(verdict: PrVerdict): ReportItem {
  const notes: ReportNote[] = [];
  if (verdict.verdict !== "ok") {
    for (const finding of verdict.findings.slice(0, MAX_NOTES_PER_PR)) {
      const where = finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;
      notes.push({
        text: `${finding.severity} in ${oneLine(where, MAX_TITLE)}: ${oneLine(finding.title, MAX_TITLE)}`,
        code: oneLine(finding.evidence.quote, MAX_QUOTE),
      });
    }
    if (verdict.findings.length > MAX_NOTES_PER_PR) {
      notes.push({ text: `…and ${verdict.findings.length - MAX_NOTES_PER_PR} more findings, see judge.json` });
    }
  }
  const url = safeUrl(verdict.url);
  return {
    pr: verdict.pr,
    title: oneLine(verdict.title, MAX_TITLE),
    ...(url === undefined ? {} : { url }),
    reason: oneLine(verdict.reason, MAX_REASON),
    notes,
  };
}

function reviewGaps(prs: readonly PrVerdict[]): string[] {
  const lines: string[] = [];
  for (const role of ["correctness", "security-observability"] as const) {
    const failed = prs.filter((item) => item.coverage[role] === "failed").map((item) => item.pr);
    const missing = prs.filter((item) => item.coverage[role] === "not-run").map((item) => item.pr);
    if (failed.length > 0) lines.push(`The ${role} reviewer failed on ${refs(failed)}.`);
    if (missing.length > 0) lines.push(`The ${role} reviewer did not review ${refs(missing)} (no model configured, or the spend cap stopped it).`);
  }
  return lines;
}

export function buildReport(input: ReportInput): ReportModel {
  const { judge } = input;
  const groups: ReportGroup[] = GROUPS.map(({ verdict, heading }) => ({
    verdict,
    heading,
    items: judge.prs.filter((item) => item.verdict === verdict).map(itemFor),
  }));

  const summary =
    judge.prCount === 0
      ? "No open PRs tonight."
      : `${plural(judge.prCount, "PR")}: ${judge.counts.blocking} blocking, ${judge.counts["needs-look"]} need a look, ${judge.counts.ok} ok. ` +
        `${plural(judge.keptFindings, "finding")} backed by the diff, ${judge.droppedFindings} dropped because their quote is not in it.`;

  const allConflicts = input.conflicts?.conflicts ?? [];
  const conflicts = allConflicts.slice(0, MAX_CONFLICT_LINES).map(
    (item) => `${item.kind} ${oneLine(item.subject, MAX_TITLE)}: review ${refs(item.reviewOrder)} in that order. ${oneLine(item.reason, MAX_REASON)}`,
  );
  if (allConflicts.length > MAX_CONFLICT_LINES) conflicts.push(`…and ${allConflicts.length - MAX_CONFLICT_LINES} more, see conflicts.json`);

  const problems = [...reviewGaps(judge.prs), ...input.logProblems.map((line) => oneLine(line, MAX_REASON))];

  const cut = judge.prs.filter((item) => item.diffTruncated).map((item) => item.pr);
  const incomplete = input.conflicts?.incompletePrs ?? [];
  const notChecked = [
    "The Judge read only the reviewers' findings, the saved diffs and the conflicts. Dependency advisories, benchmark numbers and SonarQube issues were not read.",
    "A finding is backed when its quoted line is in the saved diff. No code was run and no test was run.",
  ];
  if (cut.length > 0) notChecked.push(`The diff was cut at the size limit, so only its start was reviewed: ${refs(cut)}.`);
  if (incomplete.length > 0) notChecked.push(`File or function data may be incomplete, so conflicts can be missed: ${refs(incomplete)}.`);

  const footer: string[] = [];
  if (input.spentUsd !== undefined) {
    const cap = input.maxSpendUsd === undefined ? "" : ` of a $${input.maxSpendUsd.toFixed(2)} cap`;
    footer.push(`Model spend tonight: $${input.spentUsd.toFixed(4)}${cap}.`);
  }
  footer.push("Evidence for every verdict is in judge.json next to the night's data.");

  return { date: input.date, target: oneLine(input.target, MAX_TITLE), summary, groups, conflicts, problems, notChecked, footer };
}

// ---- Markdown ---------------------------------------------------------------------------------------------------

/** Escape text so Markdown shows it as written. `#` and `@` are broken up so nothing links to an issue or pings a user. */
function mdText(text: string): string {
  return text.replace(/[\\`*_[\]<>|&~#]/g, "\\$&").replace(/@/g, "@\u200b");
}

function mdCode(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

function mdPr(item: ReportItem): string {
  return item.url === undefined ? `PR ${item.pr}` : `[#${item.pr}](${item.url})`;
}

export function renderMarkdown(report: ReportModel): string {
  const out: string[] = [`# Night Watch morning report: ${report.date}`, "", `Target ${mdCode(report.target)}. ${mdText(report.summary)}`, ""];
  for (const group of report.groups) {
    out.push(`## ${group.heading} (${group.items.length})`, "");
    if (group.items.length === 0) out.push("None.");
    for (const item of group.items) {
      out.push(`- ${mdPr(item)} ${mdText(item.title)}: ${mdText(item.reason)}`);
      for (const note of item.notes) out.push(`  - ${mdText(note.text)}${note.code === undefined ? "" : ` ${mdCode(note.code)}`}`);
    }
    out.push("");
  }
  out.push("## Conflicts", "");
  if (report.conflicts.length === 0) out.push("None found.");
  for (const line of report.conflicts) out.push(`- ${mdText(line)}`);
  out.push("", "## What went wrong", "");
  if (report.problems.length === 0) out.push("Nothing the log or the Judge recorded.");
  for (const line of report.problems) out.push(`- ${mdText(line)}`);
  out.push("", "## Not checked", "");
  for (const line of report.notChecked) out.push(`- ${mdText(line)}`);
  out.push("", ...report.footer.map((line) => mdText(line)), "");
  return out.join("\n");
}

// ---- HTML -------------------------------------------------------------------------------------------------------

function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const STYLE = `
body{margin:0;background:#f6f7f9;color:#1b1f24;font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:60rem;margin:0 auto;padding:1.5rem 1rem 3rem}
h1{font-size:1.4rem;margin:0 0 .25rem}
h2{font-size:1.05rem;margin:1.4rem 0 .4rem;padding-left:.6rem;border-left:.3rem solid #8a94a0}
h2.blocking{border-color:#c62828}h2.needs-look{border-color:#b58900}h2.ok{border-color:#2e7d32}
ul{margin:.2rem 0;padding-left:1.2rem}li{margin:.25rem 0}ul ul{font-size:.92rem;color:#3d4650}
code{background:#e8ebef;border-radius:3px;padding:0 .25rem;font:13px ui-monospace,Menlo,monospace;overflow-wrap:anywhere}
.summary{margin:.2rem 0 0}.muted{color:#5b6570}a{color:#0b57d0}
`.trim();

function htmlPr(item: ReportItem): string {
  const label = item.url === undefined ? `PR ${item.pr}` : `#${item.pr}`;
  return item.url === undefined ? esc(label) : `<a href="${esc(item.url)}" rel="noopener noreferrer">${esc(label)}</a>`;
}

function htmlList(lines: readonly string[], empty: string): string {
  if (lines.length === 0) return `<p class="muted">${esc(empty)}</p>`;
  return `<ul>${lines.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>`;
}

/** A single page with its style inline and no script, no font, no image and no other file. */
export function renderHtml(report: ReportModel): string {
  const title = `Night Watch morning report: ${report.date}`;
  const groups = report.groups
    .map((group) => {
      const items = group.items
        .map((item) => {
          const notes = item.notes
            .map((note) => `<li>${esc(note.text)}${note.code === undefined ? "" : ` <code>${esc(note.code)}</code>`}</li>`)
            .join("");
          return `<li>${htmlPr(item)} ${esc(item.title)}: ${esc(item.reason)}${notes === "" ? "" : `<ul>${notes}</ul>`}</li>`;
        })
        .join("");
      return `<h2 class="${group.verdict}">${esc(group.heading)} (${group.items.length})</h2>${
        items === "" ? '<p class="muted">None.</p>' : `<ul>${items}</ul>`
      }`;
    })
    .join("\n");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`,
    `<title>${esc(title)}</title>`,
    `<style>${STYLE}</style>`,
    "</head>",
    "<body>",
    "<main>",
    `<h1>${esc(title)}</h1>`,
    `<p class="summary">Target <code>${esc(report.target)}</code>. ${esc(report.summary)}</p>`,
    groups,
    `<h2>Conflicts</h2>${htmlList(report.conflicts, "None found.")}`,
    `<h2>What went wrong</h2>${htmlList(report.problems, "Nothing the log or the Judge recorded.")}`,
    `<h2>Not checked</h2>${htmlList(report.notChecked, "")}`,
    `<p class="muted">${report.footer.map(esc).join(" ")}</p>`,
    "</main>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
