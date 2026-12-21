import { runClaudeCodeWorker, type ClaudeCodeWorkerRun } from "@future-agi/omega-code-worker-adapter";
import { CallCapError, type ModelClient } from "./model.ts";

/** A plan or rate limit that is still on: saved to disk so a restart waits out what is left of it. */
export interface PauseInfo {
  /** Which limit hit in a row for this call; the wait doubles with it. */
  attempt: number;
  /** Total time this call has been paused, in milliseconds. */
  waitedMs: number;
  /** When the call may try again. */
  resumeAt: string;
  /** The step that was paused, for the log. */
  step: string;
}

export interface PauseStore {
  load(): PauseInfo | undefined;
  save(info: PauseInfo): void;
  clear(): void;
}

export interface ClaudeClientOptions {
  /** The user's own `claude` binary. */
  binary: string;
  /** Claude Code's working folder: an empty folder inside the data folders, so it has nothing to read. */
  cwd: string;
  model?: string;
  maxCalls: number;
  /** Calls already made earlier in the same night (a restart). */
  initialCalls: number;
  backoffMs: number;
  maxWaitMs: number;
  pause: PauseStore;
  /** Called when a call pauses, and again when a restart waits out a saved pause. */
  onPause?: (info: PauseInfo & { waitMs: number; resumed: boolean }) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** The longest single wait after a limit, so one doubling series cannot sleep for hours at once. */
const MAX_BACKOFF_MS = 30 * 60_000;
const RESET_MARGIN_MS = 5_000;

const LIMIT_PATTERN =
  /usage limit|rate[ _-]?limit|limit reached|hit your limit|reached your .{0,40}limit|too many requests|\b429\b|overloaded|quota/i;
const RESET_EPOCH = /\|\s*(\d{10})\b/;

/** Whether a failed run failed because the plan (or the service) is out of room for now. */
export function isPlanLimit(run: ClaudeCodeWorkerRun): boolean {
  if (run.ok) return false;
  const text = `${run.result?.result ?? ""} ${run.stderrTail ?? ""} ${run.reason ?? ""}`;
  return LIMIT_PATTERN.test(text);
}

/** The reset time Claude Code names (`...limit reached|<epoch seconds>`), in milliseconds, when it names one. */
function resetAt(run: ClaudeCodeWorkerRun): number | undefined {
  const match = RESET_EPOCH.exec(`${run.result?.result ?? ""} ${run.stderrTail ?? ""}`);
  return match?.[1] === undefined ? undefined : Number(match[1]) * 1000;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

export class PlanLimitExhaustedError extends Error {
  override readonly name = "PlanLimitExhaustedError";
}

/**
 * A model client that runs the user's own Claude Code once per call (`claude -p --output-format json`), through the
 * adapter that Omega ships. The call gets no tools: only the prompt goes in on standard input, only the JSON answer is
 * read, the mode is `dontAsk` (every tool call is denied), one turn is allowed, and the working folder is empty.
 * Any tool call the model tries makes the run fail instead of acting. The adapter removes `ANTHROPIC_API_KEY` from the
 * environment, so Claude Code uses its own sign-in; no credential is read or forwarded here.
 *
 * When Claude Code reports a usage or rate limit, the pause is saved, the call waits with doubling backoff (or until
 * the reset time Claude names), and the same call is tried again. A restart waits out what is left of a saved pause.
 */
export function createClaudeClient(options: ClaudeClientOptions): ModelClient {
  const sleep = options.sleep ?? defaultSleep;
  let calls = options.initialCalls;
  let exhausted: PlanLimitExhaustedError | undefined;

  async function waitOutSavedPause(): Promise<PauseInfo | undefined> {
    const saved = options.pause.load();
    if (saved === undefined) return undefined;
    const left = Date.parse(saved.resumeAt) - Date.now();
    if (left > 0) {
      options.onPause?.({ ...saved, waitMs: left, resumed: true });
      await sleep(left);
    }
    return saved;
  }

  function waitFor(run: ClaudeCodeWorkerRun, attempt: number): number {
    const backoff = Math.min(options.backoffMs * 2 ** (attempt - 1), MAX_BACKOFF_MS);
    const reset = resetAt(run);
    if (reset === undefined) return backoff;
    const untilReset = reset - Date.now() + RESET_MARGIN_MS;
    return untilReset > 0 && untilReset <= options.maxWaitMs ? untilReset : backoff;
  }

  return {
    kind: "claude-code",
    provider: options.model === undefined ? "claude-code" : `claude-code:${options.model}`,
    async ask({ instructions, prompt, step }) {
      if (exhausted) throw exhausted;
      if (calls >= options.maxCalls) {
        throw new CallCapError(`the limit of ${options.maxCalls} model calls per night is reached`);
      }
      const earlier = await waitOutSavedPause();
      let attempt = earlier?.attempt ?? 0;
      let waited = earlier?.waitedMs ?? 0;
      for (;;) {
        const run = await runClaudeCodeWorker({
          binary: options.binary,
          task: `${instructions}\n\n${prompt}`,
          cwd: options.cwd,
          permissionMode: "dontAsk",
          maxTurns: 1,
          ...(options.model === undefined ? {} : { model: options.model }),
        });
        if (isPlanLimit(run)) {
          attempt += 1;
          const waitMs = waitFor(run, attempt);
          if (waited + waitMs > options.maxWaitMs) {
            options.pause.clear();
            exhausted = new PlanLimitExhaustedError(
              `the Claude plan limit was still on after waiting ${Math.round(waited / 1000)}s, so no more calls are made tonight`,
            );
            throw exhausted;
          }
          waited += waitMs;
          const info: PauseInfo = { attempt, waitedMs: waited, resumeAt: new Date(Date.now() + waitMs).toISOString(), step };
          options.pause.save(info);
          options.onPause?.({ ...info, waitMs, resumed: false });
          await sleep(waitMs);
          continue;
        }
        options.pause.clear();
        calls += 1;
        if (!run.ok) throw new Error(run.reason ?? "Claude Code failed.");
        const answer = run.result?.result;
        if (typeof answer !== "string" || answer.trim() === "") throw new Error("Claude Code returned no text.");
        return answer;
      }
    },
    usage: () => ({ calls }),
    usageLine: () => `${calls} of ${options.maxCalls} model calls`,
    priorLine: () => `model calls so far tonight: ${calls} of ${options.maxCalls}`,
    spentUsd: () => 0,
    isCapError: (error) => error instanceof CallCapError || error instanceof PlanLimitExhaustedError,
    capMessage: (error) => (error instanceof Error ? error.message : String(error)),
  };
}
