import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const script = new URL("../scripts/night-supervisor.sh", import.meta.url).pathname;
const run = (...args: string[]) => spawnSync("bash", [script, "--check-args", ...args], { encoding: "utf8" });

test("night supervisor takes --date, --hours and --every", () => {
  const r = run("--date", "2026-12-22", "--hours", "6", "--every", "60m");
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), "date=2026-12-22 hours=6 every=60m");
});

test("night supervisor rejects bad arguments", () => {
  assert.equal(run("--date", "tomorrow").status, 2);
  assert.equal(run("--every", "1h").status, 2);
  assert.equal(run("--bogus").status, 2);
});
