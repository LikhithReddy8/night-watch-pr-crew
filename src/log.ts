import { SafeRoot } from "./safe-fs.ts";
import { parseNightDate } from "./validate.ts";

export type LogFn = (step: string, message: string) => void;

const MAX_LINE = 2000;

// Each pattern is linear: no nested or overlapping quantifiers.
const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\bgithub_pat_\w{20,}/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/\b(?:sk|pk)-[\w-]{16,}/g, "[redacted]"],
  [/\bBearer\s+[\w.~+/=-]{8,}/gi, "Bearer [redacted]"],
  [/\b(authorization|token|password|passwd|secret|api[_-]?key)(\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?\S+/gi, "$1$2[redacted]"],
  [/\/\/[^\s/@:]+:[^\s/@]+@/g, "//[redacted]@"],
];

/**
 * Make text safe to write to a log or the terminal: redact tokens and passwords, turn line breaks and other
 * control characters into spaces (so one call is one line and a value cannot forge a log line), and cap the length.
 */
export function sanitizeLogText(text: string): string {
  let clean = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) clean = clean.replace(pattern, replacement);
  clean = clean.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/ {2,}/g, " ").trim();
  return clean.length > MAX_LINE ? `${clean.slice(0, MAX_LINE)}…[truncated]` : clean;
}

/** Today's date as YYYY-MM-DD in local time. */
export function todayStamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * A synchronous, append-only run log: `runs/night-<date>.log`, one `<ISO time> [<step>] <message>` line per call.
 * The date is validated, the file can only be inside `runsDir`, and the message is sanitized.
 * Each line is written before the call returns, so a SIGKILL right after a step still leaves its line on disk.
 */
export function createRunLog(runsDir: string, date: string): { log: LogFn; file: string } {
  const root = SafeRoot.open(runsDir);
  const name = `night-${parseNightDate(date)}.log`;
  const log: LogFn = (step, message) => {
    const label = step.replace(/[^\w-]/g, "_");
    root.append(name, `${new Date().toISOString()} [${label}] ${sanitizeLogText(message)}\n`);
  };
  return { log, file: root.path(name) };
}
