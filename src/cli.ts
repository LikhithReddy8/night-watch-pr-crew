import { relative } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.ts";
import { sanitizeLogText, todayStamp } from "./log.ts";
import { runNight } from "./night.ts";
import { parseNightDate } from "./validate.ts";

/** Print one line to the terminal, sanitized the same way as the run log. */
function say(write: (line: string) => void, text: string): void {
  write(sanitizeLogText(text));
}

try {
  const { values } = parseArgs({
    options: {
      config: { type: "string", default: "night-watch.config.json" },
      date: { type: "string" },
    },
  });
  const date = parseNightDate(values.date ?? todayStamp());
  const config = loadConfig(values.config);
  const { collected, detected, reviewed } = await runNight({ config, date });
  say(console.log, `Collected ${collected.prs.length} open PRs from ${collected.target}`);
  say(console.log, `Found ${detected.conflicts.length} conflicts`);
  say(
    console.log,
    reviewed.status === "skipped"
      ? "Reviewers skipped: set reviewModel in the config to enable them"
      : `Reviewed ${reviewed.reviews.length} (PR, reviewer) pairs, spent $${reviewed.spentUsd.toFixed(4)} of $${reviewed.maxSpendUsd.toFixed(2)}`,
  );
  say(console.log, `Data: ${relative(process.cwd(), collected.collectedFile)}`);
  say(console.log, `Conflicts: ${relative(process.cwd(), detected.conflictsFile)}`);
  say(console.log, `Log:  ${relative(process.cwd(), collected.logFile)}`);
} catch (error) {
  say(console.error, error instanceof Error ? error.message : String(error));
  process.exit(1);
}
