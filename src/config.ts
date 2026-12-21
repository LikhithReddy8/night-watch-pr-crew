import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, resolve, sep } from "node:path";
import { resolveInside } from "./safe-fs.ts";

export interface NightWatchConfig {
  /** `owner/repo` of the repository to watch. */
  target: string;
  /** Most open PRs to collect in one night. */
  maxPrs: number;
  /** Where checkpoints and collected data live, one folder per night. */
  stateDir: string;
  /** Where the readable `night-<date>.log` files go. */
  runsDir: string;
  /** The GitHub CLI binary. */
  ghBin: string;
  /**
   * How the reviewers reach a model. `claude-code` (default) runs the user's own `claude` binary through Omega's
   * Claude Code route and uses its sign-in, so no API key is needed. `api` calls `reviewModel` through an Omega provider.
   */
  reviewProvider: ReviewProvider;
  /** `claude-code` only: the model alias passed to `claude --model` (for example `sonnet`). Unset: Claude Code's own default. */
  claudeModel?: string;
  /** `claude-code` only: path to the `claude` binary. Unset: the first executable `claude` on PATH. */
  claudeBin?: string;
  /** `claude-code` only: most `claude` calls one night may make. A dollar cap means nothing on a plan. */
  maxModelCallsPerNight: number;
  /** `claude-code` only: first wait after a plan or rate limit, in milliseconds; it doubles on each further limit. */
  planLimitBackoffMs: number;
  /** `claude-code` only: most time one call may spend paused on plan limits before it is given up, in milliseconds. */
  planLimitMaxWaitMs: number;
  /**
   * `api` only: the model the reviewers call, as an Omega `vendor:model` string (for example `anthropic:claude-sonnet-4-6`).
   * The API key is read from the vendor's environment variable, never from this file. Without it the reviewers do not run.
   */
  reviewModel?: string;
  /** Most US dollars all reviewer model calls of one night may cost. A call that would cross it is not made. */
  maxSpendUsd: number;
  /** Night mode (`night-watch night`): how long the night lasts, in hours. */
  nightHours: number;
  /** Night mode: minutes between the starts of two cycles. */
  cycleMinutes: number;
  /** Most characters of one PR's diff sent to a reviewer; the rest is cut off and the review says so. */
  maxDiffChars: number;
  /** USD per million tokens for `reviewModel`, when Omega has no built-in price for it. Without a price the spend cap refuses every call. */
  modelPrice?: ModelPrice;
  /**
   * A file outside the repository that holds SMTP_USER, SMTP_APP_PASSWORD and REPORT_TO (for example `~/.trading-agent/.env`).
   * Unset means no email. The path is the only thing kept from the config: the file is read when the email is sent, and nothing in it is stored or logged.
   */
  emailEnvFile?: string;
}

export type ReviewProvider = "claude-code" | "api";

export interface ModelPrice {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

const TARGET_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function text(raw: Record<string, unknown>, key: string, fallback: string): string {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value === "") throw new Error(`Config "${key}" must be a non-empty string.`);
  return value;
}

const MODEL_PATTERN = /^[A-Za-z0-9_.:/-]{1,100}$/;
const CLAUDE_MODEL_PATTERN = /^[A-Za-z0-9_.:[\]-]{1,100}$/;

function wholeNumber(raw: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = raw[key] ?? fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Config "${key}" must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function number(raw: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = raw[key] ?? fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Config "${key}" must be a number from ${min} to ${max}.`);
  }
  return value;
}

function parsePrice(value: unknown): ModelPrice | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error('Config "modelPrice" must be an object.');
  const record = value as Record<string, unknown>;
  return {
    inputPerMillionUsd: number(record, "inputPerMillionUsd", Number.NaN, 0, 10_000),
    outputPerMillionUsd: number(record, "outputPerMillionUsd", Number.NaN, 0, 10_000),
  };
}

/** `~/x` is the home folder, an absolute path stays, a relative one resolves against the config's folder. The file is meant to live outside the project. */
function parseEnvFilePath(value: unknown, baseDir: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "" || value.includes("\0")) throw new Error('Config "emailEnvFile" must be a non-empty path.');
  if (value === "~" || value.startsWith("~/")) return resolve(homedir(), value.slice(2));
  return resolve(baseDir, value);
}

/** Validate a parsed config object. `stateDir` and `runsDir` resolve against `baseDir` and may not leave it. */
export function parseConfig(raw: unknown, baseDir: string): NightWatchConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Config must be a JSON object.");
  }
  const record = raw as Record<string, unknown>;
  const target = record.target;
  if (typeof target !== "string" || !TARGET_PATTERN.test(target)) {
    throw new Error('Config "target" must look like "owner/repo".');
  }
  const maxPrs = record.maxPrs ?? 100;
  if (typeof maxPrs !== "number" || !Number.isInteger(maxPrs) || maxPrs < 1 || maxPrs > 1000) {
    throw new Error('Config "maxPrs" must be a whole number from 1 to 1000.');
  }
  const reviewModel = record.reviewModel;
  if (reviewModel !== undefined && (typeof reviewModel !== "string" || !MODEL_PATTERN.test(reviewModel))) {
    throw new Error('Config "reviewModel" must look like "vendor:model".');
  }
  const modelPrice = parsePrice(record.modelPrice);
  const reviewProvider = record.reviewProvider === undefined ? "claude-code" : record.reviewProvider;
  if (reviewProvider !== "claude-code" && reviewProvider !== "api") {
    throw new Error('Config "reviewProvider" must be "claude-code" or "api".');
  }
  const claudeModel = record.claudeModel;
  if (claudeModel !== undefined && (typeof claudeModel !== "string" || !CLAUDE_MODEL_PATTERN.test(claudeModel))) {
    throw new Error('Config "claudeModel" must be a model alias or name such as "sonnet".');
  }
  const claudeBin = record.claudeBin;
  if (claudeBin !== undefined && (typeof claudeBin !== "string" || claudeBin === "" || claudeBin.includes("\0"))) {
    throw new Error('Config "claudeBin" must be a non-empty path.');
  }
  const emailEnvFile = parseEnvFilePath(record.emailEnvFile, baseDir);
  return {
    target,
    maxPrs,
    stateDir: resolveInside(baseDir, text(record, "stateDir", ".omega/night-watch")),
    runsDir: resolveInside(baseDir, text(record, "runsDir", "runs")),
    ghBin: text(record, "ghBin", "gh"),
    reviewProvider,
    ...(claudeModel === undefined ? {} : { claudeModel }),
    ...(claudeBin === undefined ? {} : { claudeBin }),
    maxModelCallsPerNight: wholeNumber(record, "maxModelCallsPerNight", 120, 1, 10_000),
    planLimitBackoffMs: wholeNumber(record, "planLimitBackoffMs", 60_000, 1, 3_600_000),
    planLimitMaxWaitMs: wholeNumber(record, "planLimitMaxWaitMs", 21_600_000, 1, 172_800_000),
    ...(reviewModel === undefined ? {} : { reviewModel }),
    nightHours: number(record, "nightHours", 6, 0.0001, 24),
    cycleMinutes: number(record, "cycleMinutes", 60, 0.0001, 1440),
    maxSpendUsd: number(record, "maxSpendUsd", 2, 0.0001, 1000),
    maxDiffChars: number(record, "maxDiffChars", 60_000, 1000, 1_000_000),
    ...(modelPrice === undefined ? {} : { modelPrice }),
    ...(emailEnvFile === undefined ? {} : { emailEnvFile }),
  };
}

/** Read a config file. It must be a `.json` file inside the folder the program was started from. */
export function loadConfig(path: string): NightWatchConfig {
  if (extname(path).toLowerCase() !== ".json") throw new Error("The config file must be a .json file.");
  const baseDir = realpathSync(process.cwd());
  let file: string;
  try {
    file = realpathSync(resolve(baseDir, path));
  } catch (error) {
    throw new Error(`Cannot read config: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!file.startsWith(baseDir + sep)) {
    throw new Error("The config file is outside the allowed folder.");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read config: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseConfig(raw, dirname(file));
}
