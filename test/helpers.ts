import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { NightWatchConfig } from "../src/config.ts";
import { FAKE_PRICE } from "./fixtures/fake-model.ts";

export const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const FAKE_GH = join(ROOT, "test", "fixtures", "fake-gh.mjs");
export const FAKE_CLAUDE = join(ROOT, "test", "fixtures", "fake-claude.mjs");
export const CLI = join(ROOT, "src", "cli.ts");
export const RUN_NIGHT = join(ROOT, "test", "fixtures", "run-night.ts");
export const RUN_NIGHT_MODE = join(ROOT, "test", "fixtures", "run-night-mode.ts");
export const DATE = "2026-01-01";
export const LOG_LINE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[[\w-]+\] .+$/;

/** A temp folder with a config that points the fake `gh` at it. The folder is removed when the test ends. */
export function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "night-watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config: NightWatchConfig = {
    target: "example/repo",
    maxPrs: 100,
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    ghBin: FAKE_GH,
    reviewProvider: "claude-code",
    claudeBin: FAKE_CLAUDE,
    maxModelCallsPerNight: 120,
    planLimitBackoffMs: 50,
    planLimitMaxWaitMs: 60_000,
    nightHours: 6,
    cycleMinutes: 60,
    maxSpendUsd: 1,
    maxDiffChars: 60_000,
    modelPrice: FAKE_PRICE,
  };
  const configFile = join(dir, "night-watch.config.json");
  // The file on disk uses folders relative to itself, as a real config does: the CLI resolves the config's real path
  // (on macOS /var is a link to /private/var), and absolute paths written through the link would fall outside it.
  writeFileSync(configFile, JSON.stringify({ ...config, stateDir: "state", runsDir: "runs" }));
  return { dir, config, configFile, ghLog: join(dir, "gh-calls.jsonl"), marker: join(dir, "stalled") };
}

export function ghCalls(file: string): string[][] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
}

/** How many times the CLI ran `gh pr <action> <number>`. */
export function countCalls(calls: string[][], action: string, number?: number): number {
  return calls.filter((args) => args[1] === action && (number === undefined || args[2] === String(number))).length;
}

export function nodeEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...extra };
}

/** Run a script with `cwd` as its working folder: the config file must be inside it. The default script is the CLI. */
export function runCli(args: string[], env: NodeJS.ProcessEnv, cwd: string, script = CLI) {
  const child = spawn(process.execPath, [script, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>((done) => {
    child.on("exit", (code, signal) => done({ code, signal, output }));
  });
  return { child, exited };
}

export async function waitFor(file: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}
