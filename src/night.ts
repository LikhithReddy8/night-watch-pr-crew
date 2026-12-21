import type { ModelProvider } from "@future-agi/omega-core";
import { runCollector, type CollectorResult } from "./collector.ts";
import type { NightWatchConfig } from "./config.ts";
import { runDetector, type DetectorOptions, type DetectorResult } from "./detector.ts";
import type { GhRunner } from "./gh.ts";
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
}

export interface NightResult {
  collected: CollectorResult;
  detected: DetectorResult;
  reviewed: ReviewerResult;
}

/** One night, in order: the Collector, the Conflict Detector, then the reviewers. Each stage has its own checkpoint. */
export async function runNight(options: NightOptions): Promise<NightResult> {
  const { config, date } = options;
  const collected = await runCollector({ config, date, ...(options.gh ? { gh: options.gh } : {}) });
  const detected = await runDetector({ config, date, ...(options.detect ? { detect: options.detect } : {}) });
  const reviewed = await runReviewers({
    config,
    date,
    ...(options.gh ? { gh: options.gh } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
  });
  return { collected, detected, reviewed };
}
