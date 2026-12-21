import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runCollector } from "../src/collector.ts";
import { isPlanLimit } from "../src/claude.ts";
import { createGh } from "../src/gh.ts";
import { runReviewers, type ReviewRecord } from "../src/reviewer.ts";
import { DATE, LOG_LINE, RUN_NIGHT, nodeEnv, runCli, scratch, waitFor } from "./helpers.ts";

interface ClaudeCall {
  pr: number;
  role: string;
  args: string[];
  cwd: string;
  hasApiKey: boolean;
  task: string;
}

function claudeCalls(file: string): ClaudeCall[] {
  return existsSync(file)
    ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as ClaudeCall)
    : [];
}

/** Set environment variables for the fake `claude` in this process (the adapter starts it with `process.env`). */
function setEnv(t: TestContext, values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
  t.after(() => {
    for (const key of Object.keys(values)) delete process.env[key];
  });
}

/** Collect the night with the fake `gh` and point the fake `claude`'s call log at a file in the temp folder. */
async function collected(t: TestContext) {
  const s = scratch(t);
  const claudeLog = join(s.dir, "claude-calls.jsonl");
  setEnv(t, { FAKE_GH_LOG: s.ghLog, FAKE_CLAUDE_LOG: claudeLog });
  await runCollector({ config: s.config, date: DATE, gh: createGh(s.config.ghBin) });
  return { ...s, claudeLog, gh: createGh(s.config.ghBin), nightDir: join(s.config.stateDir, DATE) };
}

function logText(runsDir: string): string {
  return readFileSync(join(runsDir, `night-${DATE}.log`), "utf8");
}

function usageOf(file: string): { calls: number } {
  return JSON.parse(readFileSync(file, "utf8")) as { calls: number };
}

test("claude-code is the default route; the reviewers run claude with the prompt only, no tools, no API key", async (t) => {
  const s = await collected(t);
  setEnv(t, { ANTHROPIC_API_KEY: "sk-ant-this-must-never-reach-claude" });
  const config = { ...s.config, claudeModel: "sonnet" };

  const result = await runReviewers({ config, date: DATE, gh: s.gh });

  assert.equal(result.status, "succeeded");
  assert.equal(result.provider, "claude-code");
  assert.equal(result.reviews.length, 6);
  assert.equal(result.modelCalls, 6);
  assert.equal(result.spentUsd, 0, "a plan has no per-call price");
  assert.equal(result.usageLine, "6 of 120 model calls");
  const first = result.reviews.find((review) => review.pr === 1 && review.reviewer === "correctness") as ReviewRecord;
  assert.equal(first.findings[0]?.title, "Result is computed but the retry count is never checked", "fenced JSON inside prose is read");

  const calls = claudeCalls(s.claudeLog);
  assert.equal(calls.length, 6);
  for (const call of calls) {
    assert.deepEqual(
      call.args,
      ["-p", "--output-format", "json", "--permission-mode", "dontAsk", "--model", "sonnet", "--max-turns", "1"],
      "print mode, JSON output, every tool call denied, one turn",
    );
    assert.equal(call.hasApiKey, false, "the API key is removed from claude's environment");
    assert.equal(call.cwd.replace(/^\/private/, ""), join(s.nightDir, "claude-cwd").replace(/^\/private/, ""), "claude runs in a folder inside the data folder");
    assert.match(call.task, /^You are the (Correctness|Security and Observability) reviewer/);
    assert.match(call.task, /<diff>\n[\s\S]+<\/diff>$/);
  }
  assert.deepEqual(readdirSync(join(s.nightDir, "claude-cwd")), [], "claude's working folder stays empty");

  assert.deepEqual(usageOf(join(s.nightDir, "review-calls.json")), { calls: 6 });
  assert.equal(existsSync(join(s.nightDir, "review-spend.json")), false);
  assert.equal(existsSync(join(s.nightDir, "review.pause.json")), false);
  const log = logText(s.config.runsDir);
  for (const line of log.trim().split("\n")) assert.match(line, LOG_LINE);
  assert.match(log, /reviewing 3 PRs with claude-code:sonnet, at most 120 model calls/);
  assert.match(log, /PR #1 correctness: 1 findings; 1 of 120 model calls/);
  assert.doesNotMatch(log, /sk-ant-this-must-never/);
});

test("a usage limit pauses the call, saves a checkpoint, waits, and resumes the same step", async (t) => {
  const s = await collected(t);
  const limitFile = join(s.dir, "limit-count");
  setEnv(t, { FAKE_CLAUDE_LIMIT_FILE: limitFile, FAKE_CLAUDE_LIMIT_COUNT: "2" });

  const result = await runReviewers({ config: s.config, date: DATE, gh: s.gh });

  assert.equal(result.reviews.length, 6, "every review finished after the limit lifted");
  assert.ok(result.reviews.every((review) => review.status === "ok"));
  const calls = claudeCalls(s.claudeLog);
  assert.equal(calls.length, 8, "two refused attempts plus six real calls");
  assert.deepEqual(calls.slice(0, 3).map((call) => `${call.pr} ${call.role}`), ["1 correctness", "1 correctness", "1 correctness"], "the same step was tried again");
  assert.equal(result.modelCalls, 6, "refused attempts do not count against the night's call limit");

  const log = logText(s.config.runsDir);
  const pauses = log.split("\n").filter((line) => /paused: plan limit/.test(line));
  assert.equal(pauses.length, 2);
  assert.match(pauses[0] ?? "", /paused: plan limit at PR #1 correctness; checkpoint saved, waiting 0\.1s \(limit 1 in a row/);
  assert.match(pauses[1] ?? "", /waiting 0\.1s \(limit 2 in a row/, "the wait doubles");
  assert.ok(existsSync(join(s.nightDir, "review.checkpoint.json")), "the stage had a checkpoint when it paused");
  assert.equal(existsSync(join(s.nightDir, "review.pause.json")), false, "the pause is cleared once the call goes through");
  assert.equal(log.split("\n").filter((line) => /PR #1 correctness: 1 findings/.test(line)).length, 1);
});

test("a plan limit that never lifts is given up after planLimitMaxWaitMs: the PR stays unreviewed and no more calls are made", async (t) => {
  const s = await collected(t);
  setEnv(t, { FAKE_CLAUDE_LIMIT_ALWAYS: "1" });
  const config = { ...s.config, planLimitBackoffMs: 50, planLimitMaxWaitMs: 120 };

  const result = await runReviewers({ config, date: DATE, gh: s.gh });

  assert.equal(result.status, "succeeded");
  assert.equal(result.reviews.length, 0, "nothing is saved for a call that was never answered");
  assert.equal(claudeCalls(s.claudeLog).length, 2, "after giving up, claude is not called again tonight");
  const log = logText(config.runsDir);
  assert.match(log, /PR #1 correctness: not reviewed, the Claude plan limit was still on after waiting 0s/);
  assert.match(log, /PR #3 security-observability: not reviewed, the Claude plan limit was still on/);
  assert.equal(existsSync(join(s.nightDir, "review.pause.json")), false);
});

test("the night's call limit stops further calls before they are made", async (t) => {
  const s = await collected(t);
  const config = { ...s.config, maxModelCallsPerNight: 2 };

  const result = await runReviewers({ config, date: DATE, gh: s.gh });

  assert.equal(claudeCalls(s.claudeLog).length, 2);
  assert.equal(result.reviews.length, 2);
  assert.equal(result.modelCalls, 2);
  assert.match(logText(config.runsDir), /PR #2 correctness: not reviewed, the limit of 2 model calls per night is reached/);
});

test("a tool call by claude fails that review and nothing else happens", async (t) => {
  const s = await collected(t);
  setEnv(t, { FAKE_CLAUDE_TOOL: "1" });

  const result = await runReviewers({ config: s.config, date: DATE, gh: s.gh });

  assert.equal(result.reviews.length, 6);
  for (const review of result.reviews) {
    assert.equal(review.status, "error");
    assert.deepEqual(review.findings, []);
    assert.match(review.error ?? "", /Write/);
    assert.doesNotMatch(review.error ?? "", /secret/, "what the tool would have written is not kept");
  }
  assert.deepEqual(readdirSync(join(s.nightDir, "claude-cwd")), []);
});

test("without a claude binary the stage is skipped with a log line", async (t) => {
  const s = await collected(t);
  const config = { ...s.config, claudeBin: join(s.dir, "no-such-claude") };
  const result = await runReviewers({ config, date: DATE, gh: s.gh });
  assert.equal(result.status, "skipped");
  assert.deepEqual(claudeCalls(s.claudeLog), []);
  assert.match(logText(config.runsDir), /\[reviewer\] skipped: Claude Code \(`claude`\) was not found/);
});

test("limit wording is recognised only on failed runs", () => {
  const run = (ok: boolean, text: string) =>
    ({ ok, result: { subtype: "success", isError: !ok, result: text }, reason: undefined }) as unknown as Parameters<typeof isPlanLimit>[0];
  for (const text of ["Claude AI usage limit reached|1700000000", "You've hit your limit · resets 3pm", "429 Too Many Requests", "API Error: Overloaded", "rate_limit_error"]) {
    assert.equal(isPlanLimit(run(false, text)), true, text);
  }
  assert.equal(isPlanLimit(run(false, "Something else broke")), false);
  assert.equal(isPlanLimit(run(true, "I reviewed the rate limit handling")), false, "a successful answer is never a limit");
});

test("SIGKILL while paused on a plan limit, then restart: the saved pause is waited out and the same step resumes", async (t) => {
  const { dir, config, ghLog, configFile } = scratch(t);
  const claudeLog = join(dir, "claude-calls.jsonl");
  const limitFile = join(dir, "limit-count");
  writeFileSync(configFile, JSON.stringify({ ...JSON.parse(readFileSync(configFile, "utf8")) as object, planLimitBackoffMs: 8000 }));
  const env = { FAKE_GH_LOG: ghLog, FAKE_CLAUDE_LOG: claudeLog, FAKE_CLAUDE_LIMIT_FILE: limitFile, NIGHT_ROUTE: "claude-code" };
  const nightDir = join(config.stateDir, DATE);
  const pauseFile = join(nightDir, "review.pause.json");

  // First process: the first reviewer call hits the plan limit and pauses for 8s, long enough that a busy machine cannot let it run out before the restart. Kill it during the pause.
  const first = runCli([], nodeEnv(env), dir, RUN_NIGHT);
  await waitFor(pauseFile);
  process.kill(-(first.child.pid as number), "SIGKILL");
  assert.equal((await first.exited).signal, "SIGKILL");
  assert.ok(existsSync(join(nightDir, "review.checkpoint.json")), "the review stage had a checkpoint when it paused");
  assert.equal(existsSync(join(nightDir, "reviews")) ? readdirSync(join(nightDir, "reviews")).length : 0, 0, "no review was saved yet");
  assert.equal(claudeCalls(claudeLog).length, 1);

  // Second process: it waits out what is left of the saved pause, then the same step goes through.
  const second = await runCli([], nodeEnv(env), dir, RUN_NIGHT).exited;
  assert.equal(second.code, 0, second.output);
  assert.match(second.output, /reviews: 6/);
  assert.match(second.output, /usage: 6 of 120 model calls/);
  const calls = claudeCalls(claudeLog);
  assert.equal(calls.length, 7, "one refused attempt, then six real calls");
  assert.deepEqual(calls.slice(0, 2).map((call) => `${call.pr} ${call.role}`), ["1 correctness", "1 correctness"]);
  assert.equal(existsSync(pauseFile), false);
  const log = logText(join(dir, "runs"));
  assert.match(log, /paused: plan limit at PR #1 correctness; checkpoint saved/);
  assert.match(log, /paused: plan limit \(saved before a restart\), PR #1 correctness; waiting [\d.]+s more, then resuming this step/);
  assert.match(log, /\[review\] resuming from checkpoint .*finished steps are not run again/);
  for (const line of log.trim().split("\n")) assert.match(line, LOG_LINE);

  // Third process: everything is finished.
  const third = await runCli([], nodeEnv(env), dir, RUN_NIGHT).exited;
  assert.equal(third.code, 0, third.output);
  assert.equal(claudeCalls(claudeLog).length, 7);
});

test("SIGKILL inside a claude call, then restart: finished reviews are not paid for again, the call count carries over", async (t) => {
  const { dir, config, ghLog, marker } = scratch(t);
  const claudeLog = join(dir, "claude-calls.jsonl");
  const env = { FAKE_GH_LOG: ghLog, FAKE_CLAUDE_LOG: claudeLog, NIGHT_ROUTE: "claude-code" };
  const nightDir = join(config.stateDir, DATE);

  const first = runCli([], nodeEnv({ ...env, FAKE_CLAUDE_STALL: marker, FAKE_CLAUDE_STALL_CALL: "2 correctness" }), dir, RUN_NIGHT);
  await waitFor(marker);
  process.kill(-(first.child.pid as number), "SIGKILL");
  assert.equal((await first.exited).signal, "SIGKILL");

  assert.ok(existsSync(join(nightDir, "review.checkpoint.json")));
  assert.ok(existsSync(join(nightDir, "reviews", "1.security-observability.json")));
  assert.equal(existsSync(join(nightDir, "reviews", "2.correctness.json")), false, "the interrupted review was not saved");
  assert.deepEqual(usageOf(join(nightDir, "review-calls.json")), { calls: 2 }, "calls of the finished reviews were saved");
  assert.equal(claudeCalls(claudeLog).length, 3);

  const second = await runCli([], nodeEnv(env), dir, RUN_NIGHT).exited;
  assert.equal(second.code, 0, second.output);
  assert.match(second.output, /reviews: 6/);
  assert.deepEqual(
    claudeCalls(claudeLog).map((call) => `${call.pr} ${call.role}`),
    ["1 correctness", "1 security-observability", "2 correctness", "2 correctness", "2 security-observability", "3 correctness", "3 security-observability"],
    "PR 1 was not reviewed again; the interrupted call ran once more",
  );
  assert.deepEqual(usageOf(join(nightDir, "review-calls.json")), { calls: 6 });
  const log = logText(join(dir, "runs"));
  assert.match(log, /model calls so far tonight: 2 of 120/);
  assert.match(log, /\[review\] resuming from checkpoint/);

  const third = await runCli([], nodeEnv(env), dir, RUN_NIGHT).exited;
  assert.equal(third.code, 0, third.output);
  assert.equal(claudeCalls(claudeLog).length, 7, "a finished stage makes no calls");
});
