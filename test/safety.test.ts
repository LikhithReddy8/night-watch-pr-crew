import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createRunLog, sanitizeLogText } from "../src/log.ts";
import { PathEscapeError, SafeRoot, resolveInside } from "../src/safe-fs.ts";
import { parseNightDate, parsePrNumber } from "../src/validate.ts";

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "night-watch-safety-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a date must be a real YYYY-MM-DD calendar date", () => {
  for (const good of ["2026-12-20", "2024-02-29", "2000-01-01"]) assert.equal(parseNightDate(good), good);
  const bad = [
    "../../etc/passwd",
    "2026-12-20/../../x",
    "2026-12-20\n",
    "2026-12-20 ",
    " 2026-12-20",
    "2026-12-20.log",
    "2026-13-01",
    "2026-00-10",
    "2026-02-30",
    "2025-02-29",
    "2026-12-32",
    "1999-12-31",
    "26-12-20",
    "2026/12/20",
    "２０２６-12-20",
    "",
  ];
  for (const value of bad) assert.throws(() => parseNightDate(value), /calendar date/, JSON.stringify(value));
  for (const value of [undefined, null, 20261220, {}, ["2026-12-20"]]) assert.throws(() => parseNightDate(value), /calendar date/);
});

test("a PR number must be a positive whole number", () => {
  assert.equal(parsePrNumber(18818), 18818);
  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60, "7", "../1", null, undefined]) {
    assert.throws(() => parsePrNumber(value), /positive whole number/, String(value));
  }
});

test("resolveInside accepts paths in the folder and refuses everything that leaves it", (t) => {
  const dir = tempDir(t);
  const sibling = `${dir}-evil`;
  mkdirSync(sibling);
  t.after(() => rmSync(sibling, { recursive: true, force: true }));
  assert.equal(resolveInside(dir, "a/b.json"), join(dir, "a", "b.json"));
  assert.equal(resolveInside(dir, "a/../b.json"), join(dir, "b.json"));
  for (const bad of ["..", "../x", "a/../../x", "/etc/passwd", sibling, join(sibling, "x"), "x\0.json"]) {
    assert.throws(() => resolveInside(dir, bad), PathEscapeError, JSON.stringify(bad));
  }
});

test("a symlink inside the folder cannot be used to reach outside it", (t) => {
  const dir = tempDir(t);
  const outside = tempDir(t);
  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(outside, join(dir, "link"));
  symlinkSync(join(outside, "not-there"), join(dir, "dangling"));
  const root = SafeRoot.open(dir);
  assert.throws(() => root.read("link/secret.txt"), PathEscapeError);
  assert.throws(() => root.writeAtomic("link/new.json", "{}"), PathEscapeError);
  assert.throws(() => root.writeAtomic("dangling/new.json", "{}"), PathEscapeError);
  assert.throws(() => root.mkdir("link/made"), PathEscapeError);
  assert.equal(existsSync(join(outside, "new.json")), false);
  assert.equal(existsSync(join(outside, "made")), false);
});

test("SafeRoot reads, writes atomically and appends inside its folder", (t) => {
  const root = SafeRoot.open(join(tempDir(t), "state"));
  root.mkdir("night/prs");
  root.writeAtomic("night/prs/1.json", '{"n":1}');
  assert.equal(root.read("night/prs/1.json"), '{"n":1}');
  assert.equal(root.exists("night/prs/1.json"), true);
  assert.equal(root.exists("night/prs/2.json"), false);
  assert.equal(root.exists("night/prs/1.json.tmp"), false, "no temp file is left behind");
  root.append("night/log.txt", "a\n");
  root.append("night/log.txt", "b\n");
  assert.equal(root.read("night/log.txt"), "a\nb\n");
  assert.throws(() => root.read("../outside.json"), PathEscapeError);
});

test("sanitizeLogText redacts tokens and passwords", () => {
  const secrets = [
    "ghp_" + "a".repeat(36),
    "gho_" + "B1".repeat(18),
    "github_pat_" + "x1_".repeat(12),
    "sk-" + "z".repeat(30),
  ];
  for (const secret of secrets) {
    const out = sanitizeLogText(`request failed with ${secret} in header`);
    assert.ok(!out.includes(secret), out);
    assert.match(out, /\[redacted\]/);
  }
  const opaque = "q9".repeat(10);
  assert.equal(sanitizeLogText(`Authorization: Bearer ${opaque}`), "Authorization: [redacted]");
  assert.equal(sanitizeLogText(`sent Bearer ${opaque} now`), "sent Bearer [redacted] now");
  assert.equal(sanitizeLogText("password=hunter2 next"), "password=[redacted] next");
  assert.equal(sanitizeLogText("API_KEY: abc123"), "API_KEY: [redacted]");
  assert.equal(
    sanitizeLogText("clone https://user:pass1234@github.com/a/b failed"),
    "clone https://[redacted]@github.com/a/b failed",
  );
  assert.equal(sanitizeLogText("PR #12: saved 3 files"), "PR #12: saved 3 files");
});

test("sanitizeLogText keeps one call on one line and caps length", () => {
  assert.equal(sanitizeLogText("one\ntwo\r\nthree\u2028four\u0000five\u001b[31m"), "one two three four five [31m");
  const forged = sanitizeLogText("ok\n2026-01-01T00:00:00.000Z [collector] forged line");
  assert.ok(!forged.includes("\n"));
  const long = sanitizeLogText("x".repeat(10_000));
  assert.ok(long.length < 2100);
  assert.match(long, /truncated/);
});

test("sanitizeLogText stays fast on hostile input", () => {
  const started = Date.now();
  for (const text of [" ".repeat(200_000), "a".repeat(200_000), "token" + " ".repeat(100_000) + "=", "\n \n ".repeat(50_000)]) {
    sanitizeLogText(text);
  }
  assert.ok(Date.now() - started < 2000);
});

test("the CLI refuses a bad date or an outside config before it touches any folder", (t) => {
  const dir = tempDir(t);
  const cli = join(process.cwd(), "src", "cli.ts");
  writeFileSync(join(dir, "c.json"), JSON.stringify({ target: "a/b" }));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8" });
  for (const date of ["../../x", "2026-02-30", "abc"]) {
    const result = run("--config", "c.json", "--date", date);
    assert.equal(result.status, 1, date);
    assert.match(result.stderr, /calendar date/);
  }
  const elsewhere = tempDir(t);
  writeFileSync(join(elsewhere, "c.json"), JSON.stringify({ target: "a/b" }));
  const outside = run("--config", join(elsewhere, "c.json"), "--date", "2026-12-20");
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /outside the allowed folder/);
  assert.deepEqual(readdirSync(dir), ["c.json"], "nothing was created");
});

test("the run log refuses a bad date and writes sanitized lines only inside its folder", (t) => {
  const runs = join(tempDir(t), "runs");
  for (const date of ["../../x", "2026-12-20/../../y", "2026-02-30", ""]) {
    assert.throws(() => createRunLog(runs, date), /calendar date/);
  }
  const { log, file } = createRunLog(runs, "2026-12-20");
  assert.equal(file, join(runs, "night-2026-12-20.log"));
  log("coll ector\n[fake]", `gh failed: token=${"ghp_" + "q".repeat(36)}\n2026-01-01T00:00:00.000Z [fake] injected`);
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 1, "a message cannot add lines");
  assert.match(lines[0] as string, /^\S+Z \[coll_ector__fake_\] gh failed: token=\[redacted\] 2026-01-01T00:00:00.000Z \[fake\] injected$/);
  assert.ok(!readFileSync(file, "utf8").includes("ghp_"));
});
