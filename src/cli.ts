#!/usr/bin/env node
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.ts";
import { sanitizeLogText, todayStamp } from "./log.ts";
import { heartbeatText, parseEveryMinutes, parseHours, runNightMode } from "./night-mode.ts";
import { runNight } from "./night.ts";
import { connectStudio } from "./studio-client.ts";
import { parseNightDate } from "./validate.ts";

/** Print one line to the terminal, sanitized the same way as the run log. */
function say(write: (line: string) => void, text: string): void {
  write(sanitizeLogText(text));
}

const USAGE = "Usage: night-watch [night [--hours 6] [--every 60m]] [--config file] [--date YYYY-MM-DD] [--issue owner/repo]";

/** Print what the Reporter and the other stages produced, for a one-shot night. */
async function oneShot(values: { config: string; date?: string | undefined; issue?: string | undefined }): Promise<void> {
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
      ? "Reviewers skipped: no model could be used (see the run log; reviewProvider and claudeBin or reviewModel in the config)"
      : `Reviewed ${reviewed.reviews.length} (PR, reviewer) pairs: ${reviewed.usageLine}`,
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
}

/** Night mode: the crew again and again for `--hours`, one cycle every `--every`. */
async function overNight(values: { config: string; date?: string | undefined; issue?: string | undefined; hours?: string | undefined; every?: string | undefined }): Promise<void> {
  const date = parseNightDate(values.date ?? todayStamp());
  const config = loadConfig(values.config);
  const result = await runNightMode({
    config,
    date,
    ...(values.hours === undefined ? {} : { hours: parseHours(values.hours) }),
    ...(values.every === undefined ? {} : { everyMinutes: parseEveryMinutes(values.every) }),
    ...(values.issue === undefined ? {} : { issueRepo: values.issue }),
    studio: (await connectStudio(process.env, ".omega/studio.key", join(config.runsDir, date, "studio-runs.txt"), { cycle: { stateDir: config.stateDir, date } })) ?? null,
    onCycle: (summary) => say(console.log, heartbeatText(summary)),
  });
  say(console.log, `Night ${result.date} done: ${result.cycles} cycles`);
  say(console.log, `Morning report: ${relative(process.cwd(), result.markdownFile)} and ${relative(process.cwd(), result.htmlFile)}`);
  if (result.email !== "off") say(console.log, result.email === "sent" ? "Email: morning report sent" : "Email: not sent (see the run log); the night is unaffected");
  if (result.issueUrl) say(console.log, `Issue: ${result.issueUrl}`);
}

try {
  const { values, positionals } = parseArgs({
    options: {
      config: { type: "string", default: "night-watch.config.json" },
      date: { type: "string" },
      // Off unless given: post the morning report as a GitHub Issue on OUR OWN repository (never the watched one).
      issue: { type: "string" },
      hours: { type: "string" },
      every: { type: "string" },
    },
    allowPositionals: true,
  });
  const [command, ...extra] = positionals;
  if (extra.length > 0 || (command !== undefined && command !== "night")) throw new Error(USAGE);
  if (command === "night") await overNight(values);
  else if (values.hours !== undefined || values.every !== undefined) throw new Error(`--hours and --every belong to night mode. ${USAGE}`);
  else await oneShot(values);
} catch (error) {
  say(console.error, error instanceof Error ? error.message : String(error));
  process.exit(1);
}
