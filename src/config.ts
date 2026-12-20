import { readFileSync, realpathSync } from "node:fs";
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
}

const TARGET_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function text(raw: Record<string, unknown>, key: string, fallback: string): string {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value === "") throw new Error(`Config "${key}" must be a non-empty string.`);
  return value;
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
  return {
    target,
    maxPrs,
    stateDir: resolveInside(baseDir, text(record, "stateDir", ".omega/night-watch")),
    runsDir: resolveInside(baseDir, text(record, "runsDir", "runs")),
    ghBin: text(record, "ghBin", "gh"),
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
