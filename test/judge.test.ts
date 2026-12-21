import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runCollector } from "../src/collector.ts";
import { createGh } from "../src/gh.ts";
import { runJudge, type JudgeFile } from "../src/judge.ts";
import { findQuote, indexDiff, judgePr, normalizeLine } from "../src/judging.ts";
import { runNight } from "../src/night.ts";
import { createFakeModel } from "./fixtures/fake-model.ts";
import { DATE, LOG_LINE, RUN_NIGHT, ROOT, countCalls, ghCalls, nodeEnv, runCli, scratch, waitFor } from "./helpers.ts";

const NIGHT_FIXTURE = join(ROOT, "test", "fixtures", "judge-night");
const RUN_NIGHT_JUDGE = join(ROOT, "test", "fixtures", "run-night-judge.ts");

/** A night that already has collected PRs, conflicts, saved diffs and saved reviews: copied from a fixture, so no `gh` and no model is involved. */
function fixtureNight(t: TestContext) {
  const s = scratch(t);
  cpSync(NIGHT_FIXTURE, s.config.stateDir, { recursive: true });
  return s;
}

function judgeFile(s: ReturnType<typeof scratch>): JudgeFile {
  return JSON.parse(readFileSync(join(s.config.stateDir, DATE, "judge.json"), "utf8")) as JudgeFile;
}

function runLog(s: ReturnType<typeof scratch>): string {
  return readFileSync(join(s.config.runsDir, `night-${DATE}.log`), "utf8");
}

// ---- Quotes against the saved diff ---------------------------------------------------------------------------

const DIFF = [
  "diff --git a/src/a.py b/src/a.py",
  "index 111..222 100644",
  "--- a/src/a.py",
  "+++ b/src/a.py",
  "@@ -1,6 +1,7 @@ def f():",
  " context_line = 1",
  "-removed_line = 2",
  "+added_line = 3",
  "+    indented_line   = 4",
  " more_context = 5",
  "\\ No newline at end of file",
  "+++ not_a_header = 6",
  "diff --git a/src/b.py b/src/b.py",
  "--- a/src/b.py",
  "+++ b/src/b.py",
  "@@ -1 +1,2 @@",
  "+first_in_b = 1",
  "+second_in_b = 2",
  "",
].join("\n");

test("findQuote matches added and context lines and nothing else", () => {
  const index = indexDiff(DIFF);
  assert.deepEqual(findQuote(index, "added_line = 3"), [{ file: "src/a.py", diffLine: 8 }]);
  assert.deepEqual(findQuote(index, "context_line = 1"), [{ file: "src/a.py", diffLine: 6 }], "a context line counts");
  assert.deepEqual(findQuote(index, "removed_line = 2"), [], "a removed line is not code the PR leaves behind");
  assert.deepEqual(findQuote(index, "diff --git a/src/a.py b/src/a.py"), [], "headers are not code");
  assert.deepEqual(findQuote(index, "+++ b/src/a.py"), []);
  assert.deepEqual(findQuote(index, "@@ -1,6 +1,7 @@ def f():"), []);
  assert.deepEqual(findQuote(index, "not in the diff at all"), []);
  assert.deepEqual(findQuote(index, ""), []);
  assert.deepEqual(findQuote(index, "  \n\t "), []);
});

test("findQuote ignores spacing and a copied + sign, and says which file has the line", () => {
  const index = indexDiff(DIFF);
  assert.equal(findQuote(index, "indented_line = 4")[0]?.diffLine, 9, "runs of spaces are one space");
  assert.equal(findQuote(index, "    indented_line   =\t4  ")[0]?.diffLine, 9);
  assert.equal(findQuote(index, "+added_line = 3")[0]?.diffLine, 8, "a leading + the reviewer copied along is ignored");
  assert.deepEqual(findQuote(index, "second_in_b = 2"), [{ file: "src/b.py", diffLine: 18 }]);
  assert.deepEqual(findQuote(index, "not_a_header = 6")[0], { file: "src/a.py", diffLine: 12 }, "a `+++ ` line inside a hunk is an added line");
});

test("findQuote accepts parts of lines and lines in a row only when they are long enough", () => {
  const index = indexDiff(DIFF);
  assert.deepEqual(findQuote(index, "added_li"), [], "a short fragment is not a quote");
  assert.equal(findQuote(index, "indented_line").length, 1, "13 characters of a line are enough");
  assert.equal(findQuote(index, "added_line = 3 indented_line = 4")[0]?.diffLine, 8, "two lines in a row, joined by a space");
  assert.deepEqual(findQuote(index, "context_line = 1 added_line = 3"), [], "a removed line between them breaks the run");
  assert.deepEqual(findQuote(index, "added_line = 3 first_in_b = 1"), [], "lines of different files are not in a row");
});

test("normalizeLine matches how the reviewers clean a quote", () => {
  assert.equal(normalizeLine("  a\u0000b \n\n  c  "), "a b c");
});

// ---- Verdicts over the fixture -------------------------------------------------------------------------------

test("the Judge keeps findings whose quote is in the saved diff, merges them with conflicts, and gives each PR a verdict", async (t) => {
  const s = fixtureNight(t);

  const result = await runJudge({ config: s.config, date: DATE });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.counts, { ok: 1, "needs-look": 3, blocking: 1 });
  const verdicts = new Map(result.verdicts.map((item) => [item.pr, item]));
  assert.deepEqual([...verdicts.keys()], [10, 11, 12, 13, 14]);

  // PR 11: a blocker backed by a real line, found by both reviewers (merged), plus a quote of a removed line (dropped).
  const sql = verdicts.get(11);
  assert.equal(sql?.verdict, "blocking");
  assert.equal(sql?.findings.length, 1);
  const merged = sql?.findings[0];
  assert.equal(merged?.severity, "blocker");
  assert.deepEqual(merged?.reviewers, ["correctness", "security-observability"]);
  assert.deepEqual(merged?.ids, ["correctness-11-1", "security-observability-11-1"]);
  assert.equal(merged?.title, "SQL injection through the user name");
  assert.deepEqual(merged?.evidence, {
    quote: "cur.execute(f\"SELECT * FROM users WHERE name = '{name}'\")",
    foundIn: "src/db.py",
    diffLine: 8,
    inNamedFile: true,
  });
  assert.equal(merged?.mechanicalFix, undefined, "only one of the two reviewers called the fix mechanical, and the other gave no fix");
  assert.deepEqual(sql?.dropped.map((item) => [item.id, item.reason]), [["correctness-11-2", "quote-not-in-diff"]]);
  assert.match(sql?.reason ?? "", /^1 blocker finding backed by a quoted diff line: SQL injection through the user name$/);

  // PR 10: a real major finding, an observability "blocker" the Judge caps at major, a made-up quote that is dropped, and a conflict.
  const retry = verdicts.get(10);
  assert.equal(retry?.verdict, "needs-look");
  assert.deepEqual(retry?.findings.map((item) => [item.id, item.severity, item.reviewerSeverity, item.evidence.diffLine]), [
    ["security-observability-10-1", "major", "blocker", 14],
    ["correctness-10-1", "major", "major", 16],
  ], "same severity: ordered by file, then by the line the reviewer named");
  assert.deepEqual(retry?.dropped.map((item) => item.id), ["security-observability-10-2"]);
  assert.match(retry?.reasons.join("\n") ?? "", /2 major findings/);
  assert.deepEqual(retry?.conflicts.map((item) => [item.kind, item.subject, item.with]), [["same-function", "src/retry.py::run", [13]]]);
  assert.match(retry?.reasons.join("\n") ?? "", /same-function conflict with #13 on src\/retry\.py::run/);

  // PR 12: only a minor finding and a weak same-file overlap: ok, with a note.
  const docs = verdicts.get(12);
  assert.equal(docs?.verdict, "ok");
  assert.equal(docs?.findings.length, 1);
  assert.equal(docs?.reason, "only minor findings (1), none blocking");
  assert.match(docs?.notes.join("\n") ?? "", /edits the same file as #14/);

  // PR 13: no findings, but a conflict, a cut diff and a reviewer that failed: needs a look, and says why.
  const cut = verdicts.get(13);
  assert.equal(cut?.verdict, "needs-look");
  assert.deepEqual(cut?.coverage, { correctness: "reviewed", "security-observability": "failed" });
  assert.equal(cut?.diffTruncated, true);
  assert.match(cut?.reasons.join("\n") ?? "", /the security-observability review failed/);
  assert.match(cut?.reasons.join("\n") ?? "", /cut at the size limit/);

  // PR 14: nothing was reviewed. It is never "ok" just because no finding exists.
  const unreviewed = verdicts.get(14);
  assert.equal(unreviewed?.verdict, "needs-look");
  assert.deepEqual(unreviewed?.coverage, { correctness: "not-run", "security-observability": "not-run" });
  assert.match(unreviewed?.reason ?? "", /^not reviewed/);
  assert.match(unreviewed?.notes.join("\n") ?? "", /100-file cap/);
  assert.match(unreviewed?.notes.join("\n") ?? "", /diff could not be fetched/);

  const saved = judgeFile(s);
  assert.deepEqual(saved.counts, result.counts);
  assert.equal(saved.prCount, 5);
  assert.equal(saved.keptFindings, 4);
  assert.equal(saved.droppedFindings, 2);
  assert.equal(saved.incompleteReviews, 2, "PR 13 and PR 14");
  assert.ok(existsSync(join(s.config.stateDir, DATE, "judge.checkpoint.json")));
  assert.ok(existsSync(join(s.config.stateDir, DATE, "judgments", "11.json")));
  for (const line of runLog(s).trim().split("\n")) assert.match(line, LOG_LINE);
  assert.match(runLog(s), /\[judge\] PR #11: blocking; 1 findings kept, 1 dropped/);
  assert.doesNotMatch(runLog(s), /SQL injection|cur\.execute/, "finding text never reaches the log");
});

test("a finding whose quote is real but sits in another file is kept with a note", () => {
  const diff = ["diff --git a/x.py b/x.py", "--- a/x.py", "+++ b/x.py", "@@ -1 +1 @@", "+value = compute_the_thing(1)", ""].join("\n");
  const verdict = judgePr({
    pr: { number: 1, title: "t", url: "https://github.com/e/r/pull/1", files: [], filesMayBeTruncated: false, collectedAt: "" },
    diff,
    conflicts: [],
    reviews: [
      {
        pr: 1, reviewer: "correctness", status: "ok", diffTruncated: false, rejectedFindings: 0, reviewedAt: "",
        findings: [{ id: "c-1", reviewer: "correctness", pr: 1, kind: "bug", file: "y.py", severity: "major", title: "T", detail: "", evidence: "compute_the_thing(1)" }],
      },
      { pr: 1, reviewer: "security-observability", status: "ok", diffTruncated: false, rejectedFindings: 0, reviewedAt: "", findings: [] },
    ],
  });
  assert.equal(verdict.findings.length, 1);
  assert.equal(verdict.findings[0]?.evidence.inNamedFile, false);
  assert.equal(verdict.findings[0]?.evidence.foundIn, "x.py");
  assert.match(verdict.notes.join("\n"), /names y\.py but its quote is in x\.py/);
});

test("with no saved diff nothing can be checked, so every finding is dropped and the PR is not ok", async (t) => {
  const s = fixtureNight(t);
  rmSync(join(s.config.stateDir, DATE, "diffs", "11.diff"));

  const result = await runJudge({ config: s.config, date: DATE });

  const sql = result.verdicts.find((item) => item.pr === 11);
  assert.deepEqual(sql?.findings, []);
  assert.deepEqual(sql?.dropped.map((item) => item.reason), ["no-saved-diff", "no-saved-diff", "no-saved-diff"]);
  assert.equal(sql?.verdict, "ok", "both reviewers reviewed it and nothing is backed");
  assert.match(sql?.reason ?? "", /nothing is backed by the diff \(3 reviewer claims dropped\)/);
});

test("a finished Judge stage is skipped on the next run and its output does not change", async (t) => {
  const s = fixtureNight(t);
  await runJudge({ config: s.config, date: DATE });
  const before = readFileSync(join(s.config.stateDir, DATE, "judge.json"), "utf8");

  const again = await runJudge({ config: s.config, date: DATE });

  assert.equal(readFileSync(join(s.config.stateDir, DATE, "judge.json"), "utf8"), before);
  assert.equal(again.verdicts.length, 5);
  assert.match(runLog(s), /\[judge\] already finished/);
  assert.equal(runLog(s).split("\n").filter((line) => /\[judge\] PR #11: blocking/.test(line)).length, 1);
});

test("the Judge needs the Collector's and the Conflict Detector's files", async (t) => {
  const s = fixtureNight(t);
  rmSync(join(s.config.stateDir, DATE, "conflicts.json"));
  await assert.rejects(runJudge({ config: s.config, date: DATE }), /run the Conflict Detector first/);
  rmSync(join(s.config.stateDir, DATE, "collected.json"));
  await assert.rejects(runJudge({ config: s.config, date: DATE }), /run the Collector first/);
  await assert.rejects(runJudge({ config: s.config, date: "../evil" }), /real calendar date/);
});

test("when the reviewers did not run, every PR needs a look and none is called ok", async (t) => {
  const s = fixtureNight(t);
  rmSync(join(s.config.stateDir, DATE, "reviews"), { recursive: true });
  const result = await runJudge({ config: s.config, date: DATE });
  assert.deepEqual(result.counts, { ok: 0, "needs-look": 5, blocking: 0 });
});

test("a night with no PRs gets an empty judge.json", async (t) => {
  const s = fixtureNight(t);
  const collected = JSON.parse(readFileSync(join(s.config.stateDir, DATE, "collected.json"), "utf8")) as { prs: unknown[] };
  collected.prs = [];
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(s.config.stateDir, DATE, "collected.json"), JSON.stringify(collected));
  const result = await runJudge({ config: s.config, date: DATE });
  assert.deepEqual(result.counts, { ok: 0, "needs-look": 0, blocking: 0 });
  assert.equal(judgeFile(s).prCount, 0);
});

// ---- The night, end to end ------------------------------------------------------------------------------------

test("the night runs the Judge after the reviewers and the Reporter after the Judge, with no extra gh or model call", async (t) => {
  const s = scratch(t);
  process.env.FAKE_GH_LOG = s.ghLog;
  process.env.FAKE_MODEL_LOG = join(s.dir, "model-calls.log");
  t.after(() => {
    delete process.env.FAKE_GH_LOG;
    delete process.env.FAKE_MODEL_LOG;
  });
  const gh = createGh(s.config.ghBin);
  const result = await runNight({ config: s.config, date: DATE, gh, provider: createFakeModel() });
  assert.equal(result.judged.verdicts.length, 3);
  assert.ok(existsSync(result.reported.markdownFile));
  assert.ok(existsSync(result.reported.htmlFile));
  assert.equal(result.reported.issue, undefined, "no issue unless asked");
  const stages = [...runLog(s).matchAll(/\[(list|collect|detect|review|judge|report)\] starting/g)].map((match) => match[1]);
  assert.deepEqual(stages, ["list", "collect", "detect", "review", "judge", "report"]);
  assert.equal(ghCalls(s.ghLog).filter((args) => args[0] !== "pr").length, 0, "only the Collector's and the reviewers' read-only pr commands");
});

test("the Judge works from the saved files alone: no gh and no model, even for a collected night", async (t) => {
  const s = scratch(t);
  process.env.FAKE_GH_LOG = s.ghLog;
  t.after(() => delete process.env.FAKE_GH_LOG);
  await runCollector({ config: s.config, date: DATE, gh: createGh(s.config.ghBin) });
  const { runDetector } = await import("../src/detector.ts");
  await runDetector({ config: s.config, date: DATE });
  const callsBefore = ghCalls(s.ghLog).length;
  const result = await runJudge({ config: s.config, date: DATE });
  assert.equal(ghCalls(s.ghLog).length, callsBefore);
  assert.deepEqual(result.counts, { ok: 0, "needs-look": 3, blocking: 0 }, "nothing was reviewed");
});

test("SIGKILL inside the Judge, then restart: judged PRs are not judged again, the rest finish, nothing upstream reruns", async (t) => {
  const { dir, config, ghLog, marker } = scratch(t);
  const modelLog = join(dir, "model-calls.log");
  const judgeLog = join(dir, "judge-calls.log");
  const env = { FAKE_GH_LOG: ghLog, FAKE_MODEL_LOG: modelLog, FAKE_JUDGE_LOG: judgeLog };
  const nightDir = join(config.stateDir, DATE);
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []);

  // First process: everything before the Judge finishes, PR 1 is judged, then judging PR 2 hangs. Kill it there.
  const first = runCli([], nodeEnv({ ...env, FAKE_JUDGE_STALL: marker, FAKE_JUDGE_STALL_PR: "2" }), dir, RUN_NIGHT_JUDGE);
  await waitFor(marker);
  process.kill(-(first.child.pid as number), "SIGKILL");
  assert.equal((await first.exited).signal, "SIGKILL");

  assert.ok(existsSync(join(nightDir, "review.checkpoint.json")), "the reviewers had finished");
  assert.ok(existsSync(join(nightDir, "judge.checkpoint.json")), "the Judge had a checkpoint");
  assert.ok(existsSync(join(nightDir, "judgments", "1.json")), "PR 1 was judged and saved");
  assert.equal(existsSync(join(nightDir, "judgments", "2.json")), false, "the interrupted PR was not saved");
  assert.equal(existsSync(join(nightDir, "judge.json")), false, "the Judge had not finished");
  assert.equal(existsSync(join(config.runsDir, DATE, "morning-report.md")), false, "the Reporter had not started");
  assert.deepEqual(lines(judgeLog), ["judge 1", "judge 2"]);
  const modelCallsBefore = lines(modelLog).length;
  const ghCallsBefore = ghCalls(ghLog).length;
  assert.equal(modelCallsBefore, 6);
  const judgedPr1 = readFileSync(join(nightDir, "judgments", "1.json"), "utf8");

  // Second process: nothing hangs.
  const second = await runCli([], nodeEnv(env), dir, RUN_NIGHT_JUDGE).exited;
  assert.equal(second.code, 0, second.output);
  assert.match(second.output, /judged: 3 /);
  assert.deepEqual(lines(judgeLog), ["judge 1", "judge 2", "judge 2", "judge 3"], "PR 1 was not judged again; the interrupted PR ran once more");
  assert.equal(lines(modelLog).length, modelCallsBefore, "no model call after the restart");
  assert.equal(ghCalls(ghLog).length, ghCallsBefore, "no gh call after the restart");
  assert.equal(countCalls(ghCalls(ghLog), "list"), 1);
  assert.equal(readFileSync(join(nightDir, "judgments", "1.json"), "utf8"), judgedPr1, "PR 1's saved verdict is untouched");
  const judged = JSON.parse(readFileSync(join(nightDir, "judge.json"), "utf8")) as JudgeFile;
  assert.deepEqual(judged.prs.map((item) => item.pr), [1, 2, 3]);
  assert.equal(judged.prs[0]?.dropped.length, 1, "the made-up security quote on PR 1 is dropped");
  assert.equal(judged.prs[0]?.findings.length, 1);
  assert.deepEqual(judged.prs[2]?.findings, [], "PR 3 has no findings");
  assert.equal(judged.prs[2]?.verdict, "needs-look", "but it clashes with PRs 1 and 2 on one function");
  assert.match(judged.prs[2]?.reason ?? "", /^same-function conflict with #1, #2 on pkg\/agent\.py::run_sync$/);
  assert.ok(existsSync(join(config.runsDir, DATE, "morning-report.md")));
  assert.ok(existsSync(join(config.runsDir, DATE, "morning-report.html")));
  const log = readFileSync(join(config.runsDir, `night-${DATE}.log`), "utf8");
  assert.match(log, /\[judge\] resuming from checkpoint .*finished steps are not run again/);
  assert.equal(log.split("\n").filter((line) => /\[judge\] PR #1: /.test(line)).length, 1, "PR 1's verdict is logged once");
  for (const line of log.trim().split("\n")) assert.match(line, LOG_LINE);

  // Third process: everything is finished, so nothing runs.
  const third = await runCli([], nodeEnv(env), dir, RUN_NIGHT_JUDGE).exited;
  assert.equal(third.code, 0, third.output);
  assert.equal(lines(judgeLog).length, 4);
  assert.equal(lines(modelLog).length, modelCallsBefore);
  assert.match(readFileSync(join(config.runsDir, `night-${DATE}.log`), "utf8"), /\[judge\] already finished/);
  assert.match(readFileSync(join(config.runsDir, `night-${DATE}.log`), "utf8"), /\[report\] already finished/);
});

test("the earlier SIGKILL fixture still runs a whole night through the Judge and the Reporter", async (t) => {
  const { dir, ghLog } = scratch(t);
  const done = await runCli([], nodeEnv({ FAKE_GH_LOG: ghLog }), dir, RUN_NIGHT).exited;
  assert.equal(done.code, 0, done.output);
  assert.ok(existsSync(join(dir, "runs", DATE, "morning-report.md")));
});
