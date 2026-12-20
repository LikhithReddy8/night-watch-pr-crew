import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runCollector, type PrRecord } from "../src/collector.ts";
import type { NightWatchConfig } from "../src/config.ts";
import type { GhRunner } from "../src/gh.ts";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const FAKE_GH = join(ROOT, "test", "fixtures", "fake-gh.mjs");
const CLI = join(ROOT, "src", "cli.ts");
const DATE = "2026-01-01";

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "night-watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config: NightWatchConfig = {
    target: "example/repo",
    maxPrs: 100,
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    ghBin: FAKE_GH,
  };
  const configFile = join(dir, "night-watch.config.json");
  // The file on disk uses folders relative to itself, as a real config does: the CLI resolves the config's real path
  // (on macOS /var is a link to /private/var), and absolute paths written through the link would fall outside it.
  writeFileSync(configFile, JSON.stringify({ ...config, stateDir: "state", runsDir: "runs" }));
  return { dir, config, configFile, ghLog: join(dir, "gh-calls.jsonl"), marker: join(dir, "stalled") };
}

function ghCalls(file: string): string[][] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
}

/** How many times the CLI ran `gh pr <action> <number>`. */
function countCalls(calls: string[][], action: string, number?: number): number {
  return calls.filter((args) => args[1] === action && (number === undefined || args[2] === String(number))).length;
}

function nodeEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...extra };
}

/** Run the CLI with `cwd` as its working folder: the config file must be inside it. */
function runCli(args: string[], env: NodeJS.ProcessEnv, cwd: string) {
  const child = spawn(process.execPath, [CLI, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>((done) => {
    child.on("exit", (code, signal) => done({ code, signal, output }));
  });
  return { child, exited };
}

async function waitFor(file: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

const LOG_LINE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[[\w-]+\] .+$/;

test("collects open non-draft PRs with their files and changed functions", async (t) => {
  const { config, ghLog } = scratch(t);
  process.env.FAKE_GH_LOG = ghLog;
  t.after(() => delete process.env.FAKE_GH_LOG);

  const result = await runCollector({ config, date: DATE });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.prs.map((pr) => pr.number), [1, 2, 3], "the draft PR #4 is left out");
  const first = result.prs[0] as PrRecord;
  assert.equal(first.title, "Add retries to run_sync");
  assert.deepEqual(first.files, [{ path: "pkg/agent.py", additions: 2, deletions: 1, functions: ["run_sync"] }]);

  const saved = JSON.parse(readFileSync(result.collectedFile, "utf8")) as { target: string; prs: PrRecord[] };
  assert.equal(saved.target, "example/repo");
  assert.equal(saved.prs.length, 3);
  assert.ok(existsSync(join(config.stateDir, DATE, "list.checkpoint.json")));
  assert.ok(existsSync(join(config.stateDir, DATE, "collect.checkpoint.json")));
});

test("the log has one timestamped line per step", async (t) => {
  const { config, ghLog } = scratch(t);
  process.env.FAKE_GH_LOG = ghLog;
  t.after(() => delete process.env.FAKE_GH_LOG);

  const result = await runCollector({ config, date: DATE });

  assert.equal(result.logFile, join(config.runsDir, `night-${DATE}.log`));
  const lines = readFileSync(result.logFile, "utf8").trim().split("\n");
  for (const line of lines) assert.match(line, LOG_LINE);
  const text = lines.join("\n");
  for (const step of ["list", "pr-1", "pr-2", "pr-3"]) {
    assert.match(text, new RegExp(`step ${step} started`));
    assert.match(text, new RegExp(`step ${step} finished`));
  }
  assert.match(text, /PR #2: saved 1 files, 1 changed functions/);
  assert.match(text, /checkpoint saved: superstep \d+, after_superstep/);
  assert.match(text, /done: 3 PRs written/);
});

test("running the same night again fetches nothing", async (t) => {
  const { config } = scratch(t);
  let calls = 0;
  const gh: GhRunner = (args) => {
    calls += 1;
    return new Promise((resolveCall, rejectCall) => {
      const child = spawn(FAKE_GH, [...args], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
      child.on("error", rejectCall);
      child.on("exit", () => resolveCall(out));
    });
  };

  await runCollector({ config, date: DATE, gh });
  const firstRun = calls;
  assert.equal(firstRun, 1 + 3 * 2, "one list, then a view and a diff for each of 3 PRs");

  const again = await runCollector({ config, date: DATE, gh });
  assert.equal(calls, firstRun, "no gh call on the second run");
  assert.equal(again.prs.length, 3);
  assert.match(readFileSync(again.logFile, "utf8"), /already finished/);
});

test("an empty queue finishes cleanly", async (t) => {
  const { config } = scratch(t);
  const gh: GhRunner = async () => "[]";
  const result = await runCollector({ config, date: DATE, gh });
  assert.deepEqual(result.prs, []);
  assert.match(readFileSync(result.logFile, "utf8"), /nothing to collect/);
});

test("a diff GitHub refuses is recorded as an error and the PR is still collected", async (t) => {
  const { config } = scratch(t);
  const gh: GhRunner = async (args) => {
    if (args[1] === "list") return JSON.stringify([{ number: 9, title: "Huge", isDraft: false }]);
    if (args[1] === "view") return JSON.stringify({ number: 9, title: "Huge", url: "u", files: [{ path: "a.py", additions: 1, deletions: 0 }] });
    throw new Error("gh pr diff failed: HTTP 406: diff exceeded the maximum number of lines");
  };
  const result = await runCollector({ config, date: DATE, gh });
  const pr = result.prs[0] as PrRecord;
  assert.match(pr.changedFunctionsError ?? "", /HTTP 406/);
  assert.deepEqual(pr.files, [{ path: "a.py", additions: 1, deletions: 0, functions: [] }]);
});

test("SIGKILL mid-run, then restart: resumes and does not re-fetch PRs already done", async (t) => {
  const { dir, configFile, ghLog, marker, config } = scratch(t);
  const args = ["--config", configFile, "--date", DATE];

  // First process: PR #3's diff hangs, so the process is killed while PR #3 is in flight.
  const first = runCli(args, nodeEnv({ FAKE_GH_LOG: ghLog, FAKE_GH_STALL_PR: "3", FAKE_GH_STALL_MARKER: marker }), dir);
  await waitFor(marker);
  // Kill the whole process group, so the stalled fake gh child dies with the CLI instead of lingering.
  process.kill(-(first.child.pid as number), "SIGKILL");
  const killed = await first.exited;
  assert.equal(killed.signal, "SIGKILL");

  const prsDir = join(config.stateDir, DATE, "prs");
  assert.deepEqual(readdirSync(prsDir).sort(), ["1.json", "2.json"], "PRs 1 and 2 were saved before the kill");
  assert.equal(existsSync(join(config.stateDir, DATE, "collected.json")), false);
  const before = ghCalls(ghLog);
  assert.equal(countCalls(before, "list"), 1);
  assert.equal(countCalls(before, "view", 1), 1);
  assert.equal(countCalls(before, "view", 2), 1);

  // Second process: same config and date, nothing stalls.
  const second = runCli(args, nodeEnv({ FAKE_GH_LOG: ghLog }), dir);
  const resumed = await second.exited;
  assert.equal(resumed.code, 0, resumed.output);
  assert.match(resumed.output, /Collected 3 open PRs from example\/repo/);

  const after = ghCalls(ghLog);
  assert.equal(countCalls(after, "list"), 1, "the PR list is not fetched again");
  assert.equal(countCalls(after, "view", 1), 1, "PR #1 is not fetched again");
  assert.equal(countCalls(after, "view", 2), 1, "PR #2 is not fetched again");
  assert.equal(countCalls(after, "view", 3), 2, "PR #3 was in flight when killed, so it runs once more");

  const collected = JSON.parse(readFileSync(join(config.stateDir, DATE, "collected.json"), "utf8")) as { prs: PrRecord[] };
  assert.deepEqual(collected.prs.map((pr) => pr.number), [1, 2, 3]);

  const log = readFileSync(join(dir, "runs", `night-${DATE}.log`), "utf8");
  assert.match(log, /\[collect\] resuming from checkpoint .*finished steps are not run again/);
  assert.match(log, /\[list\] already finished/);
  assert.doesNotMatch(log, /\[collect\] step pr-1 started[\s\S]*\[collect\] resuming[\s\S]*\[collect\] step pr-1 started/);
  for (const line of log.trim().split("\n")) assert.match(line, LOG_LINE);
});
