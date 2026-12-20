// Runs a whole night (Collector, then Conflict Detector) with a detect function that can be made to hang or to leave a
// trace, so tests can kill the process inside the detector stage and count how often detection ran.
//   FAKE_DETECT_LOG     appended with one line per call of the detect function
//   FAKE_DETECT_STALL   a marker file: when set, the detect function writes it and then hangs
import { appendFileSync, writeFileSync } from "node:fs";
import { loadConfig } from "../../src/config.ts";
import { detectConflicts } from "../../src/conflicts.ts";
import { runNight } from "../../src/night.ts";

const callLog = process.env.FAKE_DETECT_LOG;
const stallMarker = process.env.FAKE_DETECT_STALL;

const config = loadConfig("night-watch.config.json");
const result = await runNight({
  config,
  date: process.env.NIGHT_DATE ?? "2026-01-01",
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
