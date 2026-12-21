// Runs a whole night (Collector, Conflict Detector, reviewers with the fake model, Judge, Reporter) and lets a test
// kill the process inside the Judge and count how often each PR was judged.
//   FAKE_JUDGE_LOG        appended with one line `judge <pr>` each time a PR starts being judged
//   FAKE_JUDGE_STALL      a marker file: when set, judging the PR in FAKE_JUDGE_STALL_PR writes it and then hangs
//   FAKE_JUDGE_STALL_PR   e.g. `2`
//   FAKE_MODEL_*          see fake-model.ts
import { appendFileSync, writeFileSync } from "node:fs";
import { loadConfig } from "../../src/config.ts";
import { runNight } from "../../src/night.ts";
import { createFakeModel } from "./fake-model.ts";

const callLog = process.env.FAKE_JUDGE_LOG;
const stallMarker = process.env.FAKE_JUDGE_STALL;
const stallPr = process.env.FAKE_JUDGE_STALL_PR;

const config = loadConfig("night-watch.config.json");
const result = await runNight({
  config,
  date: process.env.NIGHT_DATE ?? "2026-01-01",
  provider: createFakeModel(),
  beforeJudge: async (pr) => {
    if (callLog) appendFileSync(callLog, `judge ${pr}\n`);
    if (stallMarker && stallPr === String(pr)) {
      writeFileSync(stallMarker, "stalled");
      await new Promise((done) => setTimeout(done, 120_000));
    }
  },
});
const { counts } = result.judged;
console.log(`judged: ${result.judged.verdicts.length} blocking=${counts.blocking} needs-look=${counts["needs-look"]} ok=${counts.ok}`);
console.log(`report: ${result.reported.markdownFile}`);
