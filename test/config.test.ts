import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { loadConfig, parseConfig } from "../src/config.ts";

test("the shipped config targets pydantic/pydantic-ai", () => {
  const config = loadConfig("night-watch.config.json");
  assert.equal(config.target, "pydantic/pydantic-ai");
  assert.equal(config.ghBin, "gh");
});

test("only the target is required, and relative paths resolve against the config's folder", () => {
  const config = parseConfig({ target: "octo/cat" }, "/tmp/base");
  assert.equal(config.target, "octo/cat");
  assert.equal(config.maxPrs, 100);
  assert.equal(config.runsDir, resolve("/tmp/base", "runs"));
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
