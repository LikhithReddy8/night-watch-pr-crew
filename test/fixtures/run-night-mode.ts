// Runs night mode with the config in the working folder, a few short cycles, and the fake `gh` and `claude` named by it.
//   NIGHT_CYCLES     number of cycles (default 3)
//   NIGHT_EVERY_MS   milliseconds between cycle starts (default 300)
//   NIGHT_DATE       the night's date (default 2026-01-01)
// The fake `claude` and `gh` read their own FAKE_* variables (see fake-claude.mjs and fake-gh.mjs).
import { loadConfig } from "../../src/config.ts";
import { runNightMode } from "../../src/night-mode.ts";

const result = await runNightMode({
  config: loadConfig("night-watch.config.json"),
  date: process.env.NIGHT_DATE ?? "2026-01-01",
  cycles: Number(process.env.NIGHT_CYCLES ?? 3),
  everyMs: Number(process.env.NIGHT_EVERY_MS ?? 300),
});
console.log(`cycles: ${result.cycles}`);
console.log(`email: ${result.email}`);
