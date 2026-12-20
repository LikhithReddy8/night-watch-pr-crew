import { relative } from "node:path";
import { parseArgs } from "node:util";
import { runCollector } from "./collector.ts";
import { loadConfig } from "./config.ts";
import { sanitizeLogText, todayStamp } from "./log.ts";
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
  const result = await runCollector({ config, date });
  say(console.log, `Collected ${result.prs.length} open PRs from ${result.target}`);
  say(console.log, `Data: ${relative(process.cwd(), result.collectedFile)}`);
  say(console.log, `Log:  ${relative(process.cwd(), result.logFile)}`);
} catch (error) {
  say(console.error, error instanceof Error ? error.message : String(error));
  process.exit(1);
}
