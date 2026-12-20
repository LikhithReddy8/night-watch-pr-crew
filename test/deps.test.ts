import assert from "node:assert/strict";
import { test } from "node:test";
import { parseChangedDependencies } from "../src/deps.ts";

function diffOf(file: string, lines: string[]): string {
  return [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -1,5 +1,6 @@", ...lines].join("\n");
}

test("pyproject.toml: added, removed and bumped dependencies are found, and names are normalized", () => {
  const diff = diffOf("pyproject.toml", [
    ' dependencies = [',
    '+    "httpx>=0.27",',
    '-    "Pydantic_Core>=2.0",',
    '+    "pydantic.core>=2.1; python_version >= \'3.9\'",',
    '+    "openai[realtime]==1.2",',
    '+    "tomli",',
    '+requires-python = ">=3.10"',
    '+    "Programming Language :: Python :: 3",',
    ' ]',
  ]);
  assert.deepEqual(parseChangedDependencies(diff), [
    { file: "pyproject.toml", name: "httpx" },
    { file: "pyproject.toml", name: "pydantic-core" },
    { file: "pyproject.toml", name: "openai" },
    { file: "pyproject.toml", name: "tomli" },
  ]);
});

test("pyproject.toml: poetry-style entries are found, but plain metadata is not", () => {
  const diff = diffOf("sub/pyproject.toml", [
    '+requests = "^2.31"',
    '+rich = { version = "^13", extras = ["x"] }',
    '+python = "^3.10"',
    '+version = "1.2.3"',
    '+name = "thing"',
    '+pydantic-ai-slim = { workspace = true }',
  ]);
  assert.deepEqual(parseChangedDependencies(diff).map((change) => change.name), ["requests", "rich"]);
});

test("package.json: dependency entries are found, metadata, scripts and engines are not", () => {
  const diff = diffOf("web/package.json", [
    '+    "name": "web",',
    '+    "version": "1.0.0",',
    '+    "test": "node --test",',
    '+    "node": ">=22",',
    '+    "@types/node": "^22.0.0",',
    '+    "Lodash": "4.17.21",',
    '-    "left-pad": "workspace:*",',
  ]);
  assert.deepEqual(parseChangedDependencies(diff), [
    { file: "web/package.json", name: "@types/node" },
    { file: "web/package.json", name: "lodash" },
    { file: "web/package.json", name: "left-pad" },
  ]);
});

test("requirements files are read, comments and options are not, and each name is listed once per file", () => {
  const diff = diffOf("requirements-dev.txt", [
    "+# a comment",
    "+-r base.txt",
    "+pytest>=8",
    "-pytest>=7",
    "+Black==24.1 ; python_version > '3.8'",
  ]);
  assert.deepEqual(parseChangedDependencies(diff), [
    { file: "requirements-dev.txt", name: "pytest" },
    { file: "requirements-dev.txt", name: "black" },
  ]);
});

test("other files, lock files and lines outside a hunk are ignored", () => {
  const source = diffOf("src/app.py", ['+    "httpx>=0.27",']);
  const lock = diffOf("uv.lock", ['+name = "httpx"', '+    "httpx>=0.27",']);
  const header = ["diff --git a/pyproject.toml b/pyproject.toml", '+++ b/pyproject.toml', '+    "httpx>=0.27",'].join("\n");
  assert.deepEqual(parseChangedDependencies([source, lock, header].join("\n")), []);
  assert.deepEqual(parseChangedDependencies(""), []);
});
