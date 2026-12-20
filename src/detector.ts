import {
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import { nightPaths, readJson, runStage, writeJsonAtomic, type PrRecord } from "./collector.ts";
import type { NightWatchConfig } from "./config.ts";
import { detectConflicts, incompletePrs, type Conflict, type ConflictKind } from "./conflicts.ts";
import { createRunLog, type LogFn } from "./log.ts";
import { SafeRoot } from "./safe-fs.ts";
import { parseNightDate } from "./validate.ts";

export interface ConflictsFile {
  date: string;
  target: string;
  prCount: number;
  counts: Record<ConflictKind, number>;
  /** PRs whose function data may be incomplete, so conflicts involving them can be missed. */
  incompletePrs: number[];
  conflicts: Conflict[];
}

export interface DetectorResult {
  status: "succeeded";
  date: string;
  conflicts: Conflict[];
  conflictsFile: string;
  logFile: string;
}

export interface DetectorOptions {
  config: NightWatchConfig;
  date: string;
  /** Replace the detection function (tests). */
  detect?: (prs: PrRecord[]) => Conflict[] | Promise<Conflict[]>;
}

interface CollectedFile {
  date: string;
  target: string;
  prs: PrRecord[];
}

function countKinds(conflicts: readonly Conflict[]): Record<ConflictKind, number> {
  const counts: Record<ConflictKind, number> = { "same-function": 0, dependency: 0, "same-file": 0 };
  for (const conflict of conflicts) counts[conflict.kind] += 1;
  return counts;
}

function buildDetectTool(options: {
  state: SafeRoot;
  log: LogFn;
  collectedFile: string;
  conflictsFile: string;
  detect: NonNullable<DetectorOptions["detect"]>;
}) {
  const { state, log } = options;
  return tool({
    name: "detect_conflicts",
    description: "Find PRs that change the same function, the same file or the same dependency, and save conflicts.json.",
    execute: async () => {
      const collected = readJson<CollectedFile>(state, options.collectedFile);
      log("detector", `checking ${collected.prs.length} PRs for conflicts`);
      const conflicts = await options.detect(collected.prs);
      const counts = countKinds(conflicts);
      const file: ConflictsFile = {
        date: collected.date,
        target: collected.target,
        prCount: collected.prs.length,
        counts,
        incompletePrs: incompletePrs(collected.prs),
        conflicts,
      };
      writeJsonAtomic(state, options.conflictsFile, file);
      for (const conflict of conflicts) log("detector", `${conflict.kind} ${conflict.subject}: ${conflict.reason}`);
      if (file.incompletePrs.length > 0) {
        log("detector", `note: function data may be incomplete for ${file.incompletePrs.map((n) => `#${n}`).join(", ")}`);
      }
      log(
        "detector",
        `found ${conflicts.length} conflicts: ${counts["same-function"]} same-function, ${counts.dependency} dependency, ${counts["same-file"]} same-file`,
      );
      return { conflicts: conflicts.length, ...counts };
    },
  });
}

/**
 * The Conflict Detector: the stage after the Collector. One Omega workflow with its own checkpoint file, so a restart
 * after the stage finished skips it, and a restart in the middle of it runs it again from its saved checkpoint.
 * The Collector's `collected.json` must exist for the same date.
 */
export async function runDetector(options: DetectorOptions): Promise<DetectorResult> {
  const { config } = options;
  const date = parseNightDate(options.date);
  const night = nightPaths(date);
  const state = SafeRoot.open(config.stateDir);
  const { log, file: logFile } = createRunLog(config.runsDir, date);
  if (!state.exists(night.collectedFile)) {
    throw new Error(`No collected PRs for ${date}: run the Collector first.`);
  }

  const detectTool = buildDetectTool({
    state,
    log,
    collectedFile: night.collectedFile,
    conflictsFile: night.conflictsFile,
    detect: options.detect ?? detectConflicts,
  });
  const workflow = defineWorkflow({
    name: "night-watch-detect",
    steps: [inputStep(), toolStep("detect", detectTool, { arguments: {} }), outputStep()],
  });
  await runStage({ stage: "detect", workflow: workflow.workflow, tools: [detectTool], state, checkpointFile: night.detectCheckpoint, log });

  const saved = readJson<ConflictsFile>(state, night.conflictsFile);
  return { status: "succeeded", date, conflicts: saved.conflicts, conflictsFile: state.path(night.conflictsFile), logFile };
}
