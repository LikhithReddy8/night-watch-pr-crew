import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type LogFn = (step: string, message: string) => void;

/** Today's date as YYYY-MM-DD in local time. */
export function todayStamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * A synchronous, append-only run log: `runs/night-<date>.log`, one `<ISO time> [<step>] <message>` line per call.
 * Each line is written before the call returns, so a SIGKILL right after a step still leaves its line on disk.
 */
export function createRunLog(runsDir: string, date: string): { log: LogFn; file: string } {
  mkdirSync(runsDir, { recursive: true });
  const file = join(runsDir, `night-${date}.log`);
  const log: LogFn = (step, message) => {
    const clean = message.replace(/\s*\r?\n\s*/g, " ").trim();
    appendFileSync(file, `${new Date().toISOString()} [${step}] ${clean}\n`);
  };
  return { log, file };
}
