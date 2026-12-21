import { defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import { nightPaths, readJson, runStage, writeJsonAtomic, type PrRecord } from "./collector.ts";
import type { NightWatchConfig } from "./config.ts";
import type { ConflictsFile } from "./detector.ts";
import { judgePr, type PrVerdict, type Verdict } from "./judging.ts";
import { createRunLog } from "./log.ts";
import { diffFile, readReviews } from "./reviewer.ts";
import { SafeRoot } from "./safe-fs.ts";
import { parseNightDate, parsePrNumber } from "./validate.ts";

/** The Judge's files, relative to the state folder. */
export function judgePaths(date: string) {
  return {
    checkpoint: `${date}/judge.checkpoint.json`,
    judgmentsDir: `${date}/judgments`,
    file: `${date}/judge.json`,
  };
}

export function judgmentFile(date: string, pr: number): string {
  return `${judgePaths(date).judgmentsDir}/${pr}.json`;
}

/** `judge.json`: every PR's verdict, with the reason and the evidence behind it. */
export interface JudgeFile {
  date: string;
  target: string;
  prCount: number;
  counts: Record<Verdict, number>;
  /** Findings that survived the check, after merging duplicates. */
  keptFindings: number;
  /** Findings dropped because their quote is not in the saved diff (or no diff was saved). */
  droppedFindings: number;
  /** PRs at least one reviewer did not review (no saved review, a failed review, or a cut diff). */
  incompleteReviews: number;
  prs: PrVerdict[];
}

export interface JudgeResult {
  status: "succeeded";
  date: string;
  counts: Record<Verdict, number>;
  verdicts: PrVerdict[];
  judgeFile: string;
  logFile: string;
}

export interface JudgeOptions {
  config: NightWatchConfig;
  date: string;
  /** Called right before a PR is judged, once per attempt. Tests use it to leave a trace or to hang the stage. */
  beforePr?: (pr: number) => void | Promise<void>;
}

interface CollectedFile {
  date: string;
  target: string;
  prs: PrRecord[];
}

function countVerdicts(verdicts: readonly PrVerdict[]): Record<Verdict, number> {
  const counts: Record<Verdict, number> = { ok: 0, "needs-look": 0, blocking: 0 };
  for (const item of verdicts) counts[item.verdict] += 1;
  return counts;
}

/**
 * The Judge: the stage after the reviewers. It makes no model call. For each PR it keeps only the findings whose quoted
 * line is in the saved diff, merges them with the Conflict Detector's `conflicts.json` and gives the PR a verdict
 * (`ok`, `needs-look` or `blocking`) with its reason and evidence.
 *
 * One Omega workflow, one tool step per PR and a last step that writes `judge.json`, checkpointed after every step like
 * the reviewers. Each PR's verdict is saved to `judgments/<number>.json`, which is the source of truth: after a kill, a
 * PR already judged is not judged again, and the PR that was running is judged once more.
 */
export async function runJudge(options: JudgeOptions): Promise<JudgeResult> {
  const { config } = options;
  const date = parseNightDate(options.date);
  const night = nightPaths(date);
  const paths = judgePaths(date);
  const state = SafeRoot.open(config.stateDir);
  const { log, file: logFile } = createRunLog(config.runsDir, date);
  if (!state.exists(night.collectedFile)) throw new Error(`No collected PRs for ${date}: run the Collector first.`);
  if (!state.exists(night.conflictsFile)) throw new Error(`No conflicts for ${date}: run the Conflict Detector first.`);
  const collected = readJson<CollectedFile>(state, night.collectedFile);
  const conflicts = readJson<ConflictsFile>(state, night.conflictsFile).conflicts;
  const prs = new Map(collected.prs.map((pr) => [parsePrNumber(pr.number), pr]));

  const judgeTool = tool({
    name: "judge_pr",
    description: "Check one PR's findings against its saved diff and give the PR a verdict.",
    inputSchema: { number: "number" },
    execute: async (input: { number: number }): Promise<Record<string, string | number | boolean>> => {
      const number = parsePrNumber(input.number);
      const file = judgmentFile(date, number);
      if (state.exists(file)) {
        const saved = readJson<PrVerdict>(state, file);
        log("judge", `PR #${number}: already judged (${saved.verdict}), not judging again`);
        return { pr: number, verdict: saved.verdict, cached: true };
      }
      await options.beforePr?.(number);
      const record = prs.get(number);
      if (record === undefined) throw new Error(`PR #${number} is not in collected.json.`);
      const diffPath = diffFile(date, number);
      const verdict = judgePr({
        pr: record,
        reviews: readReviews(state, date, [number]),
        diff: state.exists(diffPath) ? state.read(diffPath) : undefined,
        conflicts,
      });
      state.mkdir(paths.judgmentsDir);
      writeJsonAtomic(state, file, verdict);
      log(
        "judge",
        `PR #${number}: ${verdict.verdict}; ${verdict.findings.length} findings kept, ${verdict.dropped.length} dropped, ${verdict.conflicts.length} conflicts`,
      );
      return { pr: number, verdict: verdict.verdict, kept: verdict.findings.length, dropped: verdict.dropped.length, cached: false };
    },
  });

  const writeTool = tool({
    name: "write_verdicts",
    description: "Collect every PR's saved verdict into judge.json.",
    execute: async () => {
      const verdicts = [...prs.keys()].map((number) => readJson<PrVerdict>(state, judgmentFile(date, number)));
      const counts = countVerdicts(verdicts);
      const file: JudgeFile = {
        date,
        target: collected.target,
        prCount: verdicts.length,
        counts,
        keptFindings: verdicts.reduce((sum, item) => sum + item.findings.length, 0),
        droppedFindings: verdicts.reduce((sum, item) => sum + item.dropped.length, 0),
        incompleteReviews: verdicts.filter(
          (item) => item.diffTruncated || Object.values(item.coverage).some((value) => value !== "reviewed"),
        ).length,
        prs: verdicts,
      };
      writeJsonAtomic(state, paths.file, file);
      log(
        "judge",
        `verdicts: ${counts.blocking} blocking, ${counts["needs-look"]} needs-look, ${counts.ok} ok; ${file.keptFindings} findings kept, ${file.droppedFindings} dropped`,
      );
      return { prs: verdicts.length, ...counts };
    },
  });

  log("judge", `judging ${prs.size} PRs; no model is called`);
  const workflow = defineWorkflow({
    name: "night-watch-judge",
    steps: [
      inputStep(),
      ...[...prs.keys()].map((number) => toolStep(`judge-${number}`, judgeTool, { arguments: { number } })),
      toolStep("verdicts", writeTool, { arguments: {} }),
      outputStep(),
    ],
  });
  await runStage({ stage: "judge", workflow: workflow.workflow, tools: [judgeTool, writeTool], state, checkpointFile: paths.checkpoint, log });

  const saved = readJson<JudgeFile>(state, paths.file);
  return { status: "succeeded", date, counts: saved.counts, verdicts: saved.prs, judgeFile: state.path(paths.file), logFile };
}
