import type { ModelProvider } from "@future-agi/omega-core";
import { runCollector, type CollectorResult } from "./collector.ts";
import type { NightWatchConfig } from "./config.ts";
import { runDetector, type DetectorOptions, type DetectorResult } from "./detector.ts";
import type { GhRunner } from "./gh.ts";
import type { SmtpServer } from "./email.ts";
import { runJudge, type JudgeOptions, type JudgeResult } from "./judge.ts";
import { parseIssueRepo, runReporter, type ReportResult } from "./reporter.ts";
import { runReviewers, type ReviewerResult } from "./reviewer.ts";

export interface NightOptions {
  config: NightWatchConfig;
  date: string;
  /** Replace the GitHub CLI runner (tests). */
  gh?: GhRunner;
  /** Replace the conflict detection function (tests). */
  detect?: DetectorOptions["detect"];
  /** Replace the reviewers' model provider (tests). Without it, `config.reviewModel` names one. */
  provider?: ModelProvider;
  /** Called before each PR is judged (tests). */
  beforeJudge?: JudgeOptions["beforePr"];
  /** `owner/repo` of our own repository to post the morning report to as a GitHub Issue. Off unless set. */
  issueRepo?: string;
  /** Replace the mail server (tests). Only used when `config.emailEnvFile` is set. */
  smtp?: SmtpServer;
}

export interface NightResult {
  collected: CollectorResult;
  detected: DetectorResult;
  reviewed: ReviewerResult;
  judged: JudgeResult;
  reported: ReportResult;
}

/** One night, in order: the Collector, the Conflict Detector, the reviewers, the Judge, then the Reporter. Each stage has its own checkpoint. */
export async function runNight(options: NightOptions): Promise<NightResult> {
  const { config, date } = options;
  // Refuse a bad issue repository before any stage runs, not after the night's work is done.
  if (options.issueRepo !== undefined) parseIssueRepo(options.issueRepo, config.target);
  const collected = await runCollector({ config, date, ...(options.gh ? { gh: options.gh } : {}) });
  const detected = await runDetector({ config, date, ...(options.detect ? { detect: options.detect } : {}) });
  const reviewed = await runReviewers({
    config,
    date,
    ...(options.gh ? { gh: options.gh } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
  });
  const judged = await runJudge({ config, date, ...(options.beforeJudge ? { beforePr: options.beforeJudge } : {}) });
  const reported = await runReporter({
    config,
    date,
    ...(options.gh ? { gh: options.gh } : {}),
    ...(options.issueRepo ? { issueRepo: options.issueRepo } : {}),
    ...(options.smtp ? { smtp: options.smtp } : {}),
  });
  return { collected, detected, reviewed, judged, reported };
}
