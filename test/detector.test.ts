import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { PrRecord } from "../src/collector.ts";
import { detectConflicts } from "../src/conflicts.ts";
import { runDetector, type ConflictsFile } from "../src/detector.ts";
import { createGh } from "../src/gh.ts";
import { runNight } from "../src/night.ts";
import { DATE, LOG_LINE, RUN_NIGHT, countCalls, ghCalls, nodeEnv, runCli, scratch, waitFor } from "./helpers.ts";

function fixturePr(number: number, functions: string[], lines: number, dependencies: string[] = []): PrRecord {
  return {
    number,
    title: `PR ${number}`,
    url: `https://example.test/pull/${number}`,
    files: [{ path: "pkg/agent.py", additions: lines, deletions: 0, functions }],
    filesMayBeTruncated: false,
    dependencyChanges: dependencies.map((name) => ({ file: "pyproject.toml", name })),
    collectedAt: "2026-01-01T00:00:00.000Z",
  };
}

/** Save what the Collector would have saved, so the detector can run without any `gh`. */
function saveCollected(stateDir: string, prs: PrRecord[]): void {
  mkdirSync(join(stateDir, DATE), { recursive: true });
  writeFileSync(join(stateDir, DATE, "collected.json"), JSON.stringify({ date: DATE, target: "example/repo", prs }));
}

const FIXTURE_PRS = [
  fixturePr(1, ["run_sync"], 30, ["httpx"]),
  fixturePr(2, ["run_sync"], 10, ["httpx"]),
  fixturePr(3, ["close"], 5),
];

test("the detector saves conflicts.json next to the PR data and logs one line per conflict", async (t) => {
  const { config } = scratch(t);
  saveCollected(config.stateDir, FIXTURE_PRS);

  const result = await runDetector({ config, date: DATE });

  assert.equal(result.conflictsFile, join(config.stateDir, DATE, "conflicts.json"));
  const saved = JSON.parse(readFileSync(result.conflictsFile, "utf8")) as ConflictsFile;
  assert.equal(saved.prCount, 3);
  assert.deepEqual(saved.counts, { "same-function": 1, dependency: 1, "same-file": 1 });
  assert.deepEqual(saved.conflicts.map((conflict) => conflict.kind), ["same-function", "dependency", "same-file"]);
  assert.deepEqual(saved.conflicts[0]?.reviewOrder, [2, 1]);

  const lines = readFileSync(result.logFile, "utf8").trim().split("\n");
  for (const line of lines) assert.match(line, LOG_LINE);
  const text = lines.join("\n");
  assert.match(text, /\[detector\] same-function pkg\/agent\.py::run_sync: #1, #2 all change run_sync in pkg\/agent\.py; review #2 first/);
  assert.match(text, /\[detector\] dependency httpx: /);
  assert.match(text, /\[detector\] same-file pkg\/agent\.py: #1, #2, #3 all edit/);
  assert.match(text, /\[detector\] found 3 conflicts: 1 same-function, 1 dependency, 1 same-file/);
  assert.equal(lines.filter((line) => /\[detector\] (same-function|dependency|same-file) /.test(line)).length, 3);
});

test("a finished detector stage is skipped when the same night runs again", async (t) => {
  const { config } = scratch(t);
  saveCollected(config.stateDir, FIXTURE_PRS);
  let calls = 0;
  const detect = (prs: PrRecord[]) => {
    calls += 1;
    return detectConflicts(prs);
  };

  const first = await runDetector({ config, date: DATE, detect });
  const again = await runDetector({ config, date: DATE, detect });

  assert.equal(calls, 1, "detection ran once");
  assert.deepEqual(again.conflicts, first.conflicts);
  assert.match(readFileSync(first.logFile, "utf8"), /\[detect\] already finished/);
});

test("the detector refuses to run before the Collector has saved the night", async (t) => {
  const { config } = scratch(t);
  await assert.rejects(runDetector({ config, date: DATE }), /run the Collector first/);
  await assert.rejects(runDetector({ config, date: "../x" }), /calendar date/);
});

test("a failing detection ends the stage as failed, and the next run tries it again", async (t) => {
  const { config } = scratch(t);
  saveCollected(config.stateDir, FIXTURE_PRS);
  await assert.rejects(
    runDetector({
      config,
      date: DATE,
      detect: () => {
        throw new Error("boom");
      },
    }),
    /Stage detect failed/,
  );
  assert.equal(existsSync(join(config.stateDir, DATE, "conflicts.json")), false);
  const retry = await runDetector({ config, date: DATE });
  assert.equal(retry.conflicts.length, 3);
});

test("the whole night runs the Collector and then the detector against the fake gh", async (t) => {
  const { config, ghLog } = scratch(t);
  process.env.FAKE_GH_LOG = ghLog;
  t.after(() => delete process.env.FAKE_GH_LOG);

  const { collected, detected } = await runNight({ config, date: DATE, gh: createGh(config.ghBin) });

  assert.deepEqual(collected.prs.map((pr) => pr.number), [1, 2, 3]);
  assert.deepEqual(collected.prs[0]?.dependencyChanges, [{ file: "pyproject.toml", name: "httpx" }]);
  assert.deepEqual(collected.prs[2]?.dependencyChanges, []);
  assert.deepEqual(detected.conflicts.map((conflict) => `${conflict.kind}:${conflict.subject}`), [
    "same-function:pkg/agent.py::run_sync",
    "dependency:httpx",
  ]);
});

test("SIGKILL inside the detector stage, then restart: the Collector is not redone and the detector resumes", async (t) => {
  const { dir, config, ghLog, marker } = scratch(t);
  const detectLog = join(dir, "detect-calls.log");
  const env = { FAKE_GH_LOG: ghLog, FAKE_DETECT_LOG: detectLog };

  // First process: the Collector finishes, then detection starts and hangs. Kill it there.
  const first = runCli([], nodeEnv({ ...env, FAKE_DETECT_STALL: marker }), dir, RUN_NIGHT);
  await waitFor(marker);
  process.kill(-(first.child.pid as number), "SIGKILL");
  assert.equal((await first.exited).signal, "SIGKILL");

  const nightDir = join(config.stateDir, DATE);
  assert.ok(existsSync(join(nightDir, "collected.json")), "the Collector had finished");
  assert.ok(existsSync(join(nightDir, "detect.checkpoint.json")), "the detector stage had a checkpoint");
  assert.equal(existsSync(join(nightDir, "conflicts.json")), false, "the detector had not finished");
  // The reviewers run after the detector and fetch diffs; the Collector's calls are `list` and `view`.
  const collectorCalls = () => ghCalls(ghLog).filter((args) => args[1] === "list" || args[1] === "view").length;
  const callsBefore = collectorCalls();

  // Second process: nothing hangs.
  const second = await runCli([], nodeEnv(env), dir, RUN_NIGHT).exited;
  assert.equal(second.code, 0, second.output);
  assert.match(second.output, /conflicts: 2/);
  assert.equal(collectorCalls(), callsBefore, "no Collector gh call after the restart: the Collector was not redone");
  assert.equal(countCalls(ghCalls(ghLog), "list"), 1);
  assert.equal(readFileSync(detectLog, "utf8").trim().split("\n").length, 2, "the interrupted detection ran once more, once");

  const saved = JSON.parse(readFileSync(join(nightDir, "conflicts.json"), "utf8")) as ConflictsFile;
  assert.equal(saved.conflicts.length, 2);
  const log = readFileSync(join(dir, "runs", `night-${DATE}.log`), "utf8");
  assert.match(log, /\[detect\] resuming from checkpoint .*finished steps are not run again/);
  assert.match(log, /\[collect\] already finished/);
  assert.equal(log.split("\n").filter((line) => /\[detector\] same-function /.test(line)).length, 1, "the conflict is logged once");
  for (const line of log.trim().split("\n")) assert.match(line, LOG_LINE);

  // Third process: everything is finished, so nothing runs.
  const third = await runCli([], nodeEnv(env), dir, RUN_NIGHT).exited;
  assert.equal(third.code, 0, third.output);
  assert.equal(collectorCalls(), callsBefore);
  assert.equal(readFileSync(detectLog, "utf8").trim().split("\n").length, 2, "a finished detector is not run again");
});
