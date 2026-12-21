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
      // Off unless given: post the morning report as a GitHub Issue on OUR OWN repository (never the watched one).
      issue: { type: "string" },
    },
  });
  const date = parseNightDate(values.date ?? todayStamp());
  const config = loadConfig(values.config);
  const { collected, detected, reviewed, judged, reported } = await runNight({
    config,
    date,
    ...(values.issue === undefined ? {} : { issueRepo: values.issue }),
  });
  say(console.log, `Collected ${collected.prs.length} open PRs from ${collected.target}`);
  say(console.log, `Found ${detected.conflicts.length} conflicts`);
  say(
    console.log,
    reviewed.status === "skipped"
      ? "Reviewers skipped: set reviewModel in the config to enable them"
      : `Reviewed ${reviewed.reviews.length} (PR, reviewer) pairs, spent $${reviewed.spentUsd.toFixed(4)} of $${reviewed.maxSpendUsd.toFixed(2)}`,
  );
  say(
    console.log,
    `Judged ${judged.verdicts.length} PRs: ${judged.counts.blocking} blocking, ${judged.counts["needs-look"]} needs-look, ${judged.counts.ok} ok`,
  );
  say(console.log, `Morning report: ${relative(process.cwd(), reported.markdownFile)} and ${relative(process.cwd(), reported.htmlFile)}`);
  if (reported.email !== "off") say(console.log, reported.email === "sent" ? "Email: morning report sent" : "Email: not sent (see the run log); the night is unaffected");
  if (reported.issue) say(console.log, `Issue: ${reported.issue.url}`);
  say(console.log, `Data: ${relative(process.cwd(), collected.collectedFile)}`);
  say(console.log, `Conflicts: ${relative(process.cwd(), detected.conflictsFile)}`);
  say(console.log, `Log:  ${relative(process.cwd(), collected.logFile)}`);
} catch (error) {
  say(console.error, error instanceof Error ? error.message : String(error));
  process.exit(1);
}
