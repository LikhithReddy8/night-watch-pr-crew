import { runCollector, type CollectorResult } from "./collector.ts";
import type { NightWatchConfig } from "./config.ts";
import { runDetector, type DetectorOptions, type DetectorResult } from "./detector.ts";
import type { GhRunner } from "./gh.ts";

export interface NightOptions {
  config: NightWatchConfig;
  date: string;
  /** Replace the GitHub CLI runner (tests). */
  gh?: GhRunner;
  /** Replace the conflict detection function (tests). */
  detect?: DetectorOptions["detect"];
}

export interface NightResult {
  collected: CollectorResult;
  detected: DetectorResult;
}

/** One night, in order: the Collector, then the Conflict Detector. Each stage has its own checkpoint. */
export async function runNight(options: NightOptions): Promise<NightResult> {
  const { config, date } = options;
  const collected = await runCollector({ config, date, ...(options.gh ? { gh: options.gh } : {}) });
  const detected = await runDetector({ config, date, ...(options.detect ? { detect: options.detect } : {}) });
  return { collected, detected };
}
