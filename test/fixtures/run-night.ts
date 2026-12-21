// Runs a whole night (Collector, Conflict Detector, reviewers) with fakes that can be made to hang or to leave a trace,
// so tests can kill the process inside a stage and count how often its work ran.
//   FAKE_DETECT_LOG     appended with one line per call of the detect function
//   FAKE_DETECT_STALL   a marker file: when set, the detect function writes it and then hangs
//   FAKE_MODEL_*        see fake-model.ts
//   NIGHT_ROUTE         `claude-code`: no API provider is passed, so the reviewers run the fake `claude` named by the config
//   FAKE_CLAUDE_*       see fake-claude.mjs
import { appendFileSync, writeFileSync } from "node:fs";
import { loadConfig } from "../../src/config.ts";
import { detectConflicts } from "../../src/conflicts.ts";
import { runNight } from "../../src/night.ts";
import { createFakeModel } from "./fake-model.ts";

const callLog = process.env.FAKE_DETECT_LOG;
const stallMarker = process.env.FAKE_DETECT_STALL;

const config = loadConfig("night-watch.config.json");
const result = await runNight({
  config,
  date: process.env.NIGHT_DATE ?? "2026-01-01",
  ...(process.env.NIGHT_ROUTE === "claude-code" ? {} : { provider: createFakeModel() }),
  detect: async (prs) => {
    if (callLog) appendFileSync(callLog, "detect\n");
    if (stallMarker) {
      writeFileSync(stallMarker, "stalled");
      await new Promise((done) => setTimeout(done, 120_000));
    }
    return detectConflicts(prs);
  },
});
console.log(`conflicts: ${result.detected.conflicts.length}`);
console.log(`reviews: ${result.reviewed.reviews.length}`);
console.log(`usage: ${result.reviewed.usageLine}`);
