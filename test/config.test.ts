import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { loadConfig, parseConfig } from "../src/config.ts";

test("the shipped config targets pydantic/pydantic-ai", () => {
  const config = loadConfig("night-watch.config.json");
  assert.equal(config.target, "pydantic/pydantic-ai");
  assert.equal(config.ghBin, "gh");
});

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "night-watch-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("only the target is required, and relative paths resolve against the config's folder", (t) => {
  const dir = tempDir(t);
  const config = parseConfig({ target: "octo/cat" }, dir);
  assert.equal(config.target, "octo/cat");
  assert.equal(config.maxPrs, 100);
  assert.equal(config.runsDir, resolve(dir, "runs"));
  assert.equal(config.stateDir, resolve(dir, ".omega/night-watch"));
});

test("stateDir and runsDir may not leave the config's folder", (t) => {
  const dir = tempDir(t);
  const outside = tempDir(t);
  for (const bad of ["..", "../elsewhere", "a/../../x", "/etc", outside, `${dir}-sibling`]) {
    assert.throws(() => parseConfig({ target: "a/b", stateDir: bad }, dir), /outside the allowed folder/, `stateDir ${bad}`);
    assert.throws(() => parseConfig({ target: "a/b", runsDir: bad }, dir), /outside the allowed folder/, `runsDir ${bad}`);
  }
  assert.throws(() => parseConfig({ target: "a/b", runsDir: "x\0y" }, dir), /NUL/);
});

test("a folder inside the project that is a symlink to somewhere else is refused", (t) => {
  const dir = tempDir(t);
  const outside = tempDir(t);
  symlinkSync(outside, join(dir, "link"));
  assert.throws(() => parseConfig({ target: "a/b", stateDir: "link/state" }, dir), /outside the allowed folder/);
});

test("a nested folder inside the project is accepted", (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "data"));
  assert.equal(parseConfig({ target: "a/b", stateDir: "data/state" }, dir).stateDir, resolve(dir, "data/state"));
});

test("loadConfig refuses files outside the working folder and files that are not .json", (t) => {
  const outside = tempDir(t);
  const file = join(outside, "c.json");
  writeFileSync(file, JSON.stringify({ target: "a/b" }));
  assert.throws(() => loadConfig(file), /outside the allowed folder/);
  assert.throws(() => loadConfig("../../etc/passwd"), /\.json|outside the allowed folder/);
  assert.throws(() => loadConfig("package.json.txt"), /\.json/);
  assert.throws(() => loadConfig("README.md"), /\.json/);
});

test("a target that is not owner/repo is rejected", () => {
  for (const target of ["pydantic", "a/b/c", "", 7, undefined, "https://github.com/a/b"]) {
    assert.throws(() => parseConfig({ target }, "/tmp"), /owner\/repo/);
  }
});

test("bad maxPrs and non-object configs are rejected", () => {
  for (const maxPrs of [0, 1.5, "10", 5000]) {
    assert.throws(() => parseConfig({ target: "a/b", maxPrs }, "/tmp"), /maxPrs/);
  }
  for (const raw of [null, [], "a/b"]) {
    assert.throws(() => parseConfig(raw, "/tmp"), /JSON object/);
  }
});
