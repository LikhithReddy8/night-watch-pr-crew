import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createGh } from "../src/gh.ts";
import { cycleCount, heartbeatText, parseEveryMinutes, parseHours, runNightMode, type CycleSummary } from "../src/night-mode.ts";
import { startFakeSmtp } from "./fixtures/fake-smtp.ts";
import { DATE, RUN_NIGHT_MODE, ghCalls, countCalls, nodeEnv, runCli, scratch, waitFor } from "./helpers.ts";

function setEnv(t: TestContext, values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
  t.after(() => {
    for (const key of Object.keys(values)) delete process.env[key];
  });
}

function lines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

interface ClaudeCall {
  pr: number;
  role: string;
}

function claudeCalls(file: string): string[] {
  return lines(file).map((line) => {
    const call = JSON.parse(line) as ClaudeCall;
    return `${call.pr} ${call.role}`;
  });
}

test("--every and --hours are read as durations, and a night has one cycle per start", () => {
  assert.equal(parseEveryMinutes("60m"), 60);
  assert.equal(parseEveryMinutes("90s"), 1.5);
  assert.equal(parseEveryMinutes("1.5h"), 90);
  assert.equal(parseEveryMinutes("15"), 15);
  for (const bad of ["", "0", "0m", "-5m", "5x", "m", "1441m", "25h", "1e3m", "5 m; rm", "NaN"]) {
    assert.throws(() => parseEveryMinutes(bad), /--every/, JSON.stringify(bad));
  }
  assert.equal(parseHours("6"), 6);
  assert.equal(parseHours("0.5"), 0.5);
  for (const bad of ["", "0", "-1", "25", "6h", "abc"]) assert.throws(() => parseHours(bad), /--hours/, JSON.stringify(bad));
  assert.equal(cycleCount(6, 60 * 60_000), 6);
  assert.equal(cycleCount(6, 45 * 60_000), 8);
  assert.equal(cycleCount(0.1, 60 * 60_000), 1, "a night always has at least one cycle");
});

test("later cycles review only new or changed PRs, the call cap covers the whole night, and the mail goes out once", async (t) => {
  const s = scratch(t);
  const claudeLog = join(s.dir, "claude-calls.jsonl");
  setEnv(t, { FAKE_GH_LOG: s.ghLog, FAKE_GH_REBASE_PR: "2", FAKE_CLAUDE_LOG: claudeLog });
  const envDir = mkdtempSync(join(tmpdir(), "night-watch-env-"));
  const smtpDir = mkdtempSync(join(tmpdir(), "night-watch-smtp-"));
  t.after(() => {
    rmSync(envDir, { recursive: true, force: true });
    rmSync(smtpDir, { recursive: true, force: true });
  });
  const envFile = join(envDir, ".env");
  writeFileSync(envFile, "SMTP_USER=bot@example.test\nSMTP_APP_PASSWORD=made up pass\nREPORT_TO=me@example.test\n");
  const server = await startFakeSmtp(smtpDir);
  t.after(() => server.close());
  const seen: CycleSummary[] = [];

  const result = await runNightMode({
    config: { ...s.config, emailEnvFile: envFile },
    date: DATE,
    cycles: 3,
    everyMs: 200,
    gh: createGh(s.config.ghBin),
    smtp: server,
    onCycle: (summary) => seen.push(summary),
  });

  assert.equal(result.cycles, 3);
  assert.deepEqual(seen.map((item) => [item.cycle, item.prsSeen, item.newReviews, item.reusedReviews]), [
    [1, 3, 6, 0],
    [2, 3, 2, 4],
    [3, 3, 0, 6],
  ]);
  assert.deepEqual(
    claudeCalls(claudeLog),
    ["1 correctness", "1 security-observability", "2 correctness", "2 security-observability", "3 correctness", "3 security-observability", "2 correctness", "2 security-observability"],
    "cycle 2 called the model only for PR 2, whose head commit changed; cycle 3 not at all",
  );
  assert.deepEqual(seen.map((item) => item.modelCalls), [6, 8, 8], "the count runs over the whole night");

  const heartbeat = lines(join(s.config.runsDir, DATE, "run.log"));
  assert.equal(heartbeat.length, 3);
  assert.match(heartbeat[0] ?? "", /^\d{4}-\d{2}-\d{2}T[\d:.]+Z \[heartbeat\] cycle 1\/3 done: 3 PRs seen, 6 new reviews \(0 reused\), 6 model calls used \(limit 120 per night\), verdicts \d+ blocking \/ \d+ needs-look \/ \d+ ok$/);
  assert.match(heartbeat[1] ?? "", /cycle 2\/3 done: 3 PRs seen, 2 new reviews \(4 reused\), 8 model calls used/);
  assert.equal(heartbeatText(seen[2] as CycleSummary), heartbeat[2]?.replace(/^\S+ \[heartbeat\] /, ""));

  const log = readFileSync(join(s.config.runsDir, `night-${DATE}.log`), "utf8");
  assert.equal(log.split("\n").filter((line) => /\[reporter\] wrote /.test(line)).length, 3, "the report is written again after every cycle");
  assert.match(log, /cycle 2\/3: reusing 4 earlier reviews/);
  assert.equal(server.mails.length, 1, "the email is sent once, after the last cycle");
  assert.equal(result.email, "sent");
  assert.ok(statSync(result.markdownFile).isFile() && statSync(result.htmlFile).isFile());
  assert.match(readFileSync(result.markdownFile, "utf8"), /PR #1|#1/);
});

test("the night's call cap stops model calls in a later cycle too", async (t) => {
  const s = scratch(t);
  const claudeLog = join(s.dir, "claude-calls.jsonl");
  setEnv(t, { FAKE_GH_LOG: s.ghLog, FAKE_GH_REBASE_PR: "2", FAKE_CLAUDE_LOG: claudeLog });

  await runNightMode({ config: { ...s.config, maxModelCallsPerNight: 7 }, date: DATE, cycles: 2, everyMs: 100, gh: createGh(s.config.ghBin) });

  assert.equal(claudeCalls(claudeLog).length, 7, "six calls in cycle 1, one in cycle 2, then the night's limit");
  const log = readFileSync(join(s.config.runsDir, `night-${DATE}.log`), "utf8");
  assert.match(log, /PR #2 security-observability: not reviewed, the limit of 7 model calls per night is reached/);
  const last = lines(join(s.config.runsDir, DATE, "run.log")).at(-1) ?? "";
  assert.match(last, /cycle 2\/2 done: 3 PRs seen, 1 new reviews \(4 reused\), 7 model calls used \(limit 7 per night\)/);
});

test("a failed review is not reused: the next cycle tries it again", async (t) => {
  const s = scratch(t);
  const claudeLog = join(s.dir, "claude-calls.jsonl");
  setEnv(t, { FAKE_GH_LOG: s.ghLog, FAKE_CLAUDE_LOG: claudeLog, FAKE_CLAUDE_TOOL: "1" });
  await runNightMode({ config: s.config, date: DATE, cycles: 2, everyMs: 100, gh: createGh(s.config.ghBin) });
  assert.equal(claudeCalls(claudeLog).length, 12, "every review failed in cycle 1, so cycle 2 asked again");
});

test("without an email file no mail is attempted, and a bad issue repository is refused before any cycle runs", async (t) => {
  const s = scratch(t);
  setEnv(t, { FAKE_GH_LOG: s.ghLog });
  await assert.rejects(runNightMode({ config: s.config, date: DATE, cycles: 1, everyMs: 10, issueRepo: s.config.target }), /own|watched|target/i);
  assert.equal(ghCalls(s.ghLog).length, 0, "nothing ran");
  const result = await runNightMode({ config: s.config, date: DATE, cycles: 1, everyMs: 10, gh: createGh(s.config.ghBin) });
  assert.equal(result.email, "off");
});

test("SIGKILL in the middle of cycle 2, then restart: cycle 1 is not redone and cycle 2 resumes at the same step", async (t) => {
  const { dir, config, ghLog, marker } = scratch(t);
  const claudeLog = join(dir, "claude-calls.jsonl");
  const env = {
    FAKE_GH_LOG: ghLog,
    FAKE_GH_REBASE_PR: "2",
    FAKE_CLAUDE_LOG: claudeLog,
    NIGHT_CYCLES: "3",
    NIGHT_EVERY_MS: "300",
  };
  const nightDir = join(config.stateDir, DATE);
  const runLog = join(dir, "runs", DATE, "run.log");

  // First process: cycle 1 finishes; in cycle 2 PR 2 changed, and its correctness call hangs the second time it is made.
  const stall = { FAKE_CLAUDE_STALL: marker, FAKE_CLAUDE_STALL_CALL: "2 correctness", FAKE_CLAUDE_STALL_NTH: "2", FAKE_CLAUDE_STALL_COUNT: join(dir, "stall-count") };
  const first = runCli([], nodeEnv({ ...env, ...stall }), dir, RUN_NIGHT_MODE);
  await waitFor(marker);
  process.kill(-(first.child.pid as number), "SIGKILL");
  assert.equal((await first.exited).signal, "SIGKILL");

  assert.ok(existsSync(join(nightDir, "cycles", "1", "summary.json")), "cycle 1 had finished");
  assert.equal(existsSync(join(nightDir, "cycles", "2", "summary.json")), false, "cycle 2 had not");
  assert.ok(existsSync(join(nightDir, "cycles", "2", "cycle.checkpoint.json")), "cycle 2 had its own checkpoint");
  assert.ok(existsSync(join(nightDir, "cycles", "2", DATE, "review.checkpoint.json")), "and the reviewers stage inside it had one");
  assert.equal(lines(runLog).length, 1, "one heartbeat so far");
  assert.equal(claudeCalls(claudeLog).length, 7, "six calls in cycle 1 and the one that hung");
  const listCalls = countCalls(ghCalls(ghLog), "list");
  assert.equal(listCalls, 2, "the Collector ran in both cycles");

  // Second process: the same night resumes.
  const second = await runCli([], nodeEnv({ ...env, ...stall }), dir, RUN_NIGHT_MODE).exited;
  assert.equal(second.code, 0, second.output);
  assert.match(second.output, /cycles: 3/);
  assert.equal(countCalls(ghCalls(ghLog), "list"), 3, "cycle 1 and the finished Collector of cycle 2 were not redone; cycle 3 listed once");
  assert.deepEqual(
    claudeCalls(claudeLog),
    ["1 correctness", "1 security-observability", "2 correctness", "2 security-observability", "3 correctness", "3 security-observability", "2 correctness", "2 correctness", "2 security-observability"],
    "the interrupted call ran once more, then the rest of cycle 2; cycle 3 made no calls",
  );
  const heartbeat = lines(runLog);
  assert.equal(heartbeat.length, 3, "one heartbeat per cycle, none twice");
  assert.match(heartbeat[1] ?? "", /cycle 2\/3 done: 3 PRs seen, 2 new reviews \(4 reused\), 8 model calls used/);
  assert.deepEqual(JSON.parse(readFileSync(join(nightDir, "review-calls.json"), "utf8")), { calls: 8 }, "the interrupted call was never counted");
  const log = readFileSync(join(dir, "runs", `night-${DATE}.log`), "utf8");
  assert.match(log, /\[cycle-2\] resuming from checkpoint .*finished steps are not run again/);
  assert.match(log, /\[night\] resuming night /);

  // Third process: the night is over, so nothing runs.
  const third = await runCli([], nodeEnv({ ...env, ...stall }), dir, RUN_NIGHT_MODE).exited;
  assert.equal(third.code, 0, third.output);
  assert.equal(claudeCalls(claudeLog).length, 9);
  assert.equal(countCalls(ghCalls(ghLog), "list"), 3);
  assert.equal(lines(runLog).length, 3);
});
