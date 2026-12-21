import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { GhRunner } from "../src/gh.ts";
import { runJudge, type JudgeFile } from "../src/judge.ts";
import { createRunLog } from "../src/log.ts";
import { runNight } from "../src/night.ts";
import { buildReport, logProblems, renderHtml, renderMarkdown, safeUrl } from "../src/report.ts";
import { issueTitle, parseIssueRepo, runReporter } from "../src/reporter.ts";
import { DATE, ROOT, scratch } from "./helpers.ts";

const NIGHT_FIXTURE = join(ROOT, "test", "fixtures", "judge-night");

/** A night judged from the review fixtures, plus a run log with two things that went wrong. */
async function judgedNight(t: TestContext) {
  const s = scratch(t);
  cpSync(NIGHT_FIXTURE, s.config.stateDir, { recursive: true });
  const { log } = createRunLog(s.config.runsDir, DATE);
  log("collector", `night ${DATE}: target example/repo`);
  log("reviewer", "PR #13 security-observability: review failed: upstream 500 with Authorization: Bearer sk-abcdefghijklmnopqrstuvwx");
  log("detect", "step detect failed: boom\nforged: line");
  await runJudge({ config: s.config, date: DATE });
  return s;
}

function read(file: string): string {
  return readFileSync(file, "utf8");
}

/** A `gh` that fails the test when called. */
const noGh: GhRunner = async (args) => {
  throw new Error(`gh must not be called, got: ${args.join(" ")}`);
};

/** A `gh` that answers `issue list` and `issue create` like the real one, and records every call. */
function fakeIssueGh(existing: { title: string; url: string }[] = []) {
  const calls: string[][] = [];
  const gh: GhRunner = async (args) => {
    calls.push([...args]);
    if (args[0] === "issue" && args[1] === "list") return JSON.stringify(existing.map((item, index) => ({ number: index + 1, ...item })));
    if (args[0] === "issue" && args[1] === "create") return "https://github.com/our/own-repo/issues/7\n";
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return { gh, calls };
}

test("the Reporter writes runs/<date>/morning-report.md grouped by verdict, with what went wrong and what was not checked", async (t) => {
  const s = await judgedNight(t);

  const result = await runReporter({ config: s.config, date: DATE, gh: noGh });

  assert.equal(result.markdownFile, join(s.config.runsDir, DATE, "morning-report.md"));
  assert.equal(result.issue, undefined);
  const md = read(result.markdownFile);
  const headings = [...md.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
  assert.deepEqual(headings, ["Blocking (1)", "Needs a look (3)", "OK (1)", "Conflicts", "What went wrong", "Not checked"]);
  assert.match(md, /^# Night Watch morning report: 2026-01-01$/m);
  assert.match(md, /5 PRs: 1 blocking, 3 need a look, 1 ok\. 4 findings backed by the diff, 2 dropped because their quote is not in it\./);

  const section = (name: string) => md.slice(md.indexOf(`## ${name}`)).split(/\n## /)[0] ?? "";
  assert.match(section("Blocking"), /\[#11\]\(https:\/\/github\.com\/example\/repo\/pull\/11\) Fix the user lookup: 1 blocker finding backed by a quoted diff line: SQL injection through the user name/);
  assert.match(section("Blocking"), /blocker in src\/db\.py:5: SQL injection through the user name `cur\.execute\(f"SELECT \* FROM users WHERE name = '\{name\}'"\)`/);
  assert.match(section("Needs a look"), /\[#10\].*Add a retry helper: 2 major findings/);
  assert.match(section("Needs a look"), /\[#13\].*Retry one more time: same-function conflict with \\#10 on src\/retry\.py::run/);
  assert.match(section("Needs a look"), /\[#14\].*Rewrite the whole thing: not reviewed/);
  assert.match(section("OK"), /\[#12\].*only minor findings \(1\), none blocking/);
  assert.match(section("Conflicts"), /same-function src\/retry\.py::run: review \\#13, \\#10 in that order/);
  assert.match(section("What went wrong"), /The security-observability reviewer failed on \\#13\./);
  assert.match(section("What went wrong"), /The correctness reviewer did not review \\#14/);
  assert.match(section("What went wrong"), /\\\[reviewer\\\] PR \\#13 security-observability: review failed: upstream 500 with Authorization: \\\[redacted\\\]/);
  assert.match(section("What went wrong"), /step detect failed: boom forged: line/, "a log line is one line");
  assert.doesNotMatch(section("What went wrong"), /sk-abcdefghijklmnopqrstuvwx/);
  assert.doesNotMatch(section("What went wrong"), /night 2026-01-01: target/, "ordinary log lines are not problems");
  assert.match(section("Not checked"), /Dependency advisories, benchmark numbers and SonarQube issues were not read/);
  assert.match(section("Not checked"), /No code was run and no test was run/);
  assert.match(section("Not checked"), /only its start was reviewed: \\#13/);
  assert.match(section("Not checked"), /may be incomplete, so conflicts can be missed: \\#14/);
  assert.ok(md.split("\n").length <= 60, "it fits one screen");
});

test("PR titles from GitHub cannot inject Markdown: links, mentions, issue numbers and HTML are all escaped", async (t) => {
  const s = await judgedNight(t);
  const md = read((await runReporter({ config: s.config, date: DATE })).markdownFile);
  const line = md.split("\n").find((row) => row.includes("[#12]")) ?? "";
  assert.ok(line.length > 0);
  assert.doesNotMatch(line, /(?:^|[^\\])[<>]/, "every angle bracket is backslash-escaped, so no tag can form");
  assert.doesNotMatch(line, /(?:^|[^\\])\[click/, "the title's own link text cannot start a link");
  assert.match(line, /Docs \\<script\\>alert\(1\)\\<\/script\\> \\& "quotes" \\\[click\\\]\(https:\/\/evil\.example\/x\)/);
  assert.doesNotMatch(line, /@everyone/, "a mention is broken up");
  assert.match(line, /@\u200beveryone/);
  assert.match(line, /\\#1/, "#1 does not link to an issue of the repo the report is posted to");
});

test("the HTML report is one self-contained page: inline style, no script, no external file, every title escaped", async (t) => {
  const s = await judgedNight(t);
  const result = await runReporter({ config: s.config, date: DATE });
  const html = read(result.htmlFile);

  assert.equal(result.htmlFile, join(s.config.runsDir, DATE, "morning-report.html"));
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<style>[\s\S]+<\/style>/);
  assert.doesNotMatch(html, /<script/i, "no script at all");
  assert.doesNotMatch(html, /<link\b|<img\b|<iframe\b|<object\b|<embed\b|<form\b|@import|url\(/i, "nothing is loaded from anywhere");
  assert.doesNotMatch(html, /\ssrc\s*=/i);
  assert.doesNotMatch(html, /\son\w+\s*=/i, "no inline event handler");
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'/);
  assert.match(html, /Docs &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;quotes&quot; \[click\]\(https:\/\/evil\.example\/x\) @everyone #1/);
  const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
  assert.deepEqual(hrefs, [11, 10, 13, 14, 12].map((n) => `https://github.com/example/repo/pull/${n}`), "the only links are the PRs themselves");
  assert.match(html, /<h2 class="blocking">Blocking \(1\)<\/h2>/);
  assert.match(html, /<h2>What went wrong<\/h2>/);
  assert.doesNotMatch(html, /sk-abcdefghijklmnopqrstuvwx/);
});

test("a PR url that is not https is shown without a link", () => {
  assert.equal(safeUrl("javascript:alert(1)"), undefined);
  assert.equal(safeUrl("http://github.com/a/b/pull/1"), undefined);
  assert.equal(safeUrl("not a url"), undefined);
  assert.equal(safeUrl(undefined), undefined);
  assert.equal(safeUrl("https://github.com/a/b/pull/1"), "https://github.com/a/b/pull/1");
  assert.equal(safeUrl("https://example.com/a)b(c\"d"), "https://example.com/a%29b%28c%22d");
});

test("logProblems keeps failure lines without timestamps, drops duplicates and caps the list", () => {
  const stamp = "2026-01-01T01:00:00.000Z";
  const log = [
    `${stamp} [collector] found 3 open non-draft PRs: #1 #2 #3`,
    `${stamp} [review] step rc-1 failed: boom`,
    `${stamp} [review] step rc-1 failed: boom`,
    `${stamp} [reviewer] reviewing 3 PRs with some-model, spend cap $1.00`,
    `${stamp} [reviewer] PR #2 correctness: not reviewed, the spend cap of $0.02 would be crossed`,
    `${stamp} [reviewer] skipped: no reviewModel in the config, so no model call is made`,
    `${stamp} [detector] note: function data may be incomplete for #9`,
    "garbage line without a timestamp failed",
  ].join("\n");
  assert.deepEqual(logProblems(log), [
    "[review] step rc-1 failed: boom",
    "[reviewer] PR #2 correctness: not reviewed, the spend cap of $0.02 would be crossed",
    "[reviewer] skipped: no reviewModel in the config, so no model call is made",
    "[detector] note: function data may be incomplete for #9",
  ]);
  const many = Array.from({ length: 40 }, (_, i) => `${stamp} [review] step s${i} failed`).join("\n");
  const capped = logProblems(many);
  assert.equal(capped.length, 16);
  assert.equal(capped[15], "…and 25 more problem lines in the run log");
  assert.deepEqual(logProblems(""), []);
});

test("an empty night and a night with nothing wrong read honestly", async (t) => {
  const s = await judgedNight(t);
  const judge = JSON.parse(read(join(s.config.stateDir, DATE, "judge.json"))) as JudgeFile;
  const empty = buildReport({ date: DATE, target: "example/repo", judge: { ...judge, prCount: 0, prs: [], counts: { ok: 0, "needs-look": 0, blocking: 0 }, keptFindings: 0, droppedFindings: 0 }, logProblems: [] });
  const md = renderMarkdown(empty);
  assert.match(md, /No open PRs tonight\./);
  assert.match(md, /## What went wrong\n\nNothing the log or the Judge recorded\./);
  assert.match(md, /## Conflicts\n\nNone found\./);
  assert.match(renderHtml(empty), /No open PRs tonight\./);
});

test("a finding quote with backticks cannot end its code span", () => {
  const model = buildReport({
    date: DATE,
    target: "example/repo",
    logProblems: [],
    judge: {
      date: DATE, target: "example/repo", prCount: 1, counts: { ok: 0, "needs-look": 1, blocking: 0 }, keptFindings: 1, droppedFindings: 0, incompleteReviews: 0,
      prs: [{
        pr: 1, title: "t", url: "https://github.com/e/r/pull/1", verdict: "needs-look", reason: "r", reasons: ["r"], dropped: [], conflicts: [], notes: [],
        coverage: { correctness: "reviewed", "security-observability": "reviewed" }, diffTruncated: false,
        findings: [{ id: "a", ids: ["a"], reviewers: ["correctness"], kind: "bug", file: "a.md", severity: "major", reviewerSeverity: "major", title: "T", detail: "", evidence: { quote: "x `` y ` z", foundIn: "a.md", diffLine: 3, inNamedFile: true } }],
      }],
    },
  });
  assert.match(renderMarkdown(model), /major in a\.md: T ```x `` y ` z```/);
});

test("the Reporter needs the Judge's verdicts first, and a finished report stage is skipped", async (t) => {
  const s = scratch(t);
  cpSync(NIGHT_FIXTURE, s.config.stateDir, { recursive: true });
  await assert.rejects(runReporter({ config: s.config, date: DATE }), /run the Judge first/);
  await runJudge({ config: s.config, date: DATE });
  await runReporter({ config: s.config, date: DATE });
  const before = read(join(s.config.runsDir, DATE, "morning-report.md"));
  rmSync(join(s.config.runsDir, DATE, "morning-report.md"));
  await runReporter({ config: s.config, date: DATE });
  assert.equal(existsSync(join(s.config.runsDir, DATE, "morning-report.md")), false, "the finished stage is skipped, not redone");
  assert.match(read(join(s.config.runsDir, `night-${DATE}.log`)), /\[report\] already finished/);
  assert.ok(before.length > 0);
});

// ---- The optional GitHub Issue ----------------------------------------------------------------------------------

test("no issue is opened unless asked, and no gh call is made", async (t) => {
  const s = await judgedNight(t);
  const result = await runReporter({ config: s.config, date: DATE, gh: noGh });
  assert.equal(result.issue, undefined);
  assert.equal(existsSync(join(s.config.stateDir, DATE, "report-issue.json")), false);
  assert.equal(existsSync(join(s.config.stateDir, DATE, "report-issue.checkpoint.json")), false);
  assert.match(read(join(s.config.runsDir, `night-${DATE}.log`)), /\[reporter\] no GitHub issue: not requested/);
});

test("with an issue repository the report is posted once, on that repository, with the report as its body", async (t) => {
  const s = await judgedNight(t);
  const { gh, calls } = fakeIssueGh();

  const result = await runReporter({ config: s.config, date: DATE, gh, issueRepo: "our/own-repo" });

  assert.deepEqual(result.issue, { repo: "our/own-repo", title: issueTitle(DATE, "example/repo"), url: "https://github.com/our/own-repo/issues/7" });
  assert.deepEqual(calls.map((args) => args.slice(0, 2).join(" ")), ["issue list", "issue create"]);
  const create = calls[1] ?? [];
  assert.equal(create[create.indexOf("--repo") + 1], "our/own-repo");
  assert.equal(create[create.indexOf("--title") + 1], "Night Watch morning report 2026-01-01 for example/repo");
  assert.equal(create[create.indexOf("--body") + 1], read(result.markdownFile));
  assert.equal(calls.some((args) => args[args.indexOf("--repo") + 1] === "example/repo"), false, "nothing is sent to the watched repository");
  assert.ok(calls.every((args) => args[args.indexOf("--repo") + 1] === "our/own-repo"));

  // Run again: the stage is finished, so nothing is posted twice.
  await runReporter({ config: s.config, date: DATE, gh, issueRepo: "our/own-repo" });
  assert.equal(calls.length, 2);

  // Even with both checkpoints gone, the saved record stops a second issue.
  rmSync(join(s.config.stateDir, DATE, "report-issue.checkpoint.json"));
  const again = await runReporter({ config: s.config, date: DATE, gh, issueRepo: "our/own-repo" });
  assert.equal(calls.length, 2);
  assert.equal(again.issue?.url, "https://github.com/our/own-repo/issues/7");
});

test("an issue with the same title already on the repository is reused, for a kill between create and save", async (t) => {
  const s = await judgedNight(t);
  const title = issueTitle(DATE, "example/repo");
  const { gh, calls } = fakeIssueGh([
    { title: `${title} (older copy)`, url: "https://github.com/our/own-repo/issues/1" },
    { title, url: "https://github.com/our/own-repo/issues/5" },
  ]);
  const result = await runReporter({ config: s.config, date: DATE, gh, issueRepo: "our/own-repo" });
  assert.equal(result.issue?.url, "https://github.com/our/own-repo/issues/5");
  assert.deepEqual(calls.map((args) => args[1]), ["list"], "no create");
});

test("turning the issue on after a night's report was written still posts it", async (t) => {
  const s = await judgedNight(t);
  await runReporter({ config: s.config, date: DATE, gh: noGh });
  const { gh, calls } = fakeIssueGh();
  const result = await runReporter({ config: s.config, date: DATE, gh, issueRepo: "our/own-repo" });
  assert.equal(calls.length, 2);
  assert.ok(result.issue);
});

test("a failing gh issue create fails the stage loudly, and a rerun tries again without rewriting the report", async (t) => {
  const s = await judgedNight(t);
  let fail = true;
  const calls: string[] = [];
  const gh: GhRunner = async (args) => {
    calls.push(args[1] ?? "");
    if (args[1] === "list") return "[]";
    if (fail) throw new Error("gh issue create failed: HTTP 403");
    return "https://github.com/our/own-repo/issues/9\n";
  };
  await assert.rejects(runReporter({ config: s.config, date: DATE, gh, issueRepo: "our/own-repo" }), /report-issue failed|HTTP 403/);
  assert.equal(existsSync(join(s.config.stateDir, DATE, "report-issue.json")), false);
  fail = false;
  const result = await runReporter({ config: s.config, date: DATE, gh, issueRepo: "our/own-repo" });
  assert.equal(result.issue?.url, "https://github.com/our/own-repo/issues/9");
  assert.match(read(join(s.config.runsDir, `night-${DATE}.log`)), /\[report\] already finished/);
});

test("the issue repository must be ours: well-formed, and not the repository being watched", async (t) => {
  assert.equal(parseIssueRepo("our/own-repo", "example/repo"), "our/own-repo");
  for (const bad of ["example/repo", "Example/Repo", "noslash", "a/b/c", "", "a b/c", "-x/y;rm", 5, undefined]) {
    assert.throws(() => parseIssueRepo(bad, "example/repo"), /issue repository/, String(bad));
  }
  const s = scratch(t);
  const { gh, calls } = fakeIssueGh();
  await assert.rejects(runNight({ config: s.config, date: DATE, gh, issueRepo: "example/repo" }), /repository being watched/);
  assert.deepEqual(calls, [], "refused before any stage ran");
  assert.equal(existsSync(s.config.stateDir) && existsSync(join(s.config.stateDir, DATE)), false);
});
