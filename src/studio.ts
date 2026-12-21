// The crew as Omega Studio entries (`omega dev`, see omega.studio.json). One workflow per crew member, each with one
// tool step that runs that member's real stage. The stage keeps its own checkpoint under the state folder; Studio adds
// its own run record, checkpoints and history for every run started from the page or the API.
//
// Studio runs a workflow with fixed tool arguments, so the night comes from the environment:
//   NIGHT_WATCH_CONFIG   config file inside the folder omega dev was started in (default night-watch.config.json)
//   NIGHT_WATCH_DATE     YYYY-MM-DD (default today); the same date resumes that night
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import { runCollector } from "./collector.ts";
import { loadConfig } from "./config.ts";
import { runDetector } from "./detector.ts";
import { runJudge } from "./judge.ts";
import { todayStamp } from "./log.ts";
import { runReporter } from "./reporter.ts";
import { runReviewers } from "./reviewer.ts";
import { parseNightDate } from "./validate.ts";

function night() {
  return {
    config: loadConfig(process.env.NIGHT_WATCH_CONFIG ?? "night-watch.config.json"),
    date: parseNightDate(process.env.NIGHT_WATCH_DATE ?? todayStamp()),
  };
}

const runCollectorTool = tool({
  name: "run_collector",
  description: "Run the Collector for the night: list open PRs, then save each one's files and changed functions.",
  execute: async () => {
    const { config, date } = night();
    const result = await runCollector({ config, date });
    return { date, target: result.target, prs: result.prs.length };
  },
});

const runDetectorTool = tool({
  name: "run_conflict_detector",
  description: "Run the Conflict Detector on the night's collected PRs and save conflicts.json.",
  execute: async () => {
    const { config, date } = night();
    const result = await runDetector({ config, date });
    return { date, conflicts: result.conflicts.length };
  },
});

const runReviewersTool = tool({
  name: "run_reviewers",
  description: "Run the Correctness and Security + Observability reviewers on every collected PR, within the night's call cap or spend cap.",
  execute: async () => {
    const { config, date } = night();
    const result = await runReviewers({ config, date });
    return { date, status: result.status, reviews: result.reviews.length, modelCalls: result.modelCalls, spentUsd: result.spentUsd };
  },
});

const runJudgeTool = tool({
  name: "run_judge",
  description: "Run the Judge: keep only findings whose quoted line is in the saved diff, merge them with the conflicts, and give each PR a verdict.",
  execute: async () => {
    const { config, date } = night();
    const result = await runJudge({ config, date });
    return { date, prs: result.verdicts.length, ...result.counts };
  },
});

const runReporterTool = tool({
  name: "run_reporter",
  description: "Run the Reporter: write the morning report as Markdown and HTML (and send the email when the config asks for it).",
  execute: async () => {
    const { config, date } = night();
    const result = await runReporter({ config, date });
    return { date, email: result.email };
  },
});

function stage(id: string, name: string, description: string, step: ReturnType<typeof toolStep>) {
  return defineWorkflow({ id, name, description, steps: [inputStep("input"), step, outputStep("final")] });
}

export const collector = stage(
  "collector",
  "Collector",
  "Lists the open non-draft PRs of the target repo and saves each one's files, changed functions and dependency changes.",
  toolStep("collect", runCollectorTool, { arguments: {} }),
);

export const conflictDetector = stage(
  "conflict-detector",
  "Conflict Detector",
  "Finds PRs that change the same function, the same file or the same dependency, and says which to review first.",
  toolStep("detect", runDetectorTool, { arguments: {} }),
);

export const reviewers = stage(
  "reviewers",
  "Reviewers",
  "The Correctness and Security + Observability reviewers: findings with evidence for every PR, under the night's call cap or spend cap.",
  toolStep("review", runReviewersTool, { arguments: {} }),
);

export const judge = stage(
  "judge",
  "Judge",
  "Keeps only findings whose quoted line really appears in the saved diff, merges them with the conflicts, and gives each PR a verdict.",
  toolStep("judge", runJudgeTool, { arguments: {} }),
);

export const reporter = stage(
  "reporter",
  "Reporter",
  "Writes the one-screen morning report as Markdown and HTML, and optionally emails it.",
  toolStep("report", runReporterTool, { arguments: {} }),
);

/** The runtime Studio runs the entries on, with the tools they call. */
export const app = createOmega({ tools: [runCollectorTool, runDetectorTool, runReviewersTool, runJudgeTool, runReporterTool] });
