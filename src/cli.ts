import { parseArgs } from "node:util";
import { runCollector } from "./collector.ts";
import { loadConfig } from "./config.ts";
import { todayStamp } from "./log.ts";

const { values } = parseArgs({
  options: {
    config: { type: "string", default: "night-watch.config.json" },
    date: { type: "string" },
  },
});

const date = values.date ?? todayStamp();
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  console.error(`--date must be YYYY-MM-DD, got "${date}"`);
  process.exit(2);
}

try {
  const config = loadConfig(values.config);
  const result = await runCollector({ config, date });
  console.log(`Collected ${result.prs.length} open PRs from ${result.target}`);
  console.log(`Data: ${result.collectedFile}`);
  console.log(`Log:  ${result.logFile}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
