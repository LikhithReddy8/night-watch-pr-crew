import assert from "node:assert/strict";
import { test } from "node:test";
import { parseChangedFunctions } from "../src/diff.ts";

test("a changed line inside a method names the method, using the hunk's function context", () => {
  const diff = [
    "diff --git a/pkg/agent.py b/pkg/agent.py",
    "--- a/pkg/agent.py",
    "+++ b/pkg/agent.py",
    "@@ -10,6 +10,7 @@ class Agent:",
    "     def run_sync(self, prompt):",
    "-        return self.run(prompt)",
    "+        result = self.run(prompt)",
    "+        return result",
    " ",
    "     def other(self):",
    "         return None",
  ].join("\n");
  assert.deepEqual(parseChangedFunctions(diff), [{ file: "pkg/agent.py", functions: ["run_sync"] }]);
});

test("the function context on the @@ line applies when the hunk starts inside the body", () => {
  const diff = [
    "diff --git a/m.py b/m.py",
    "@@ -40,3 +40,3 @@ def build_request(model):",
    "     x = 1",
    "-    y = 2",
    "+    y = 3",
  ].join("\n");
  assert.deepEqual(parseChangedFunctions(diff), [{ file: "m.py", functions: ["build_request"] }]);
});

test("added and removed definitions are named, and a change after a dedent is outside the function", () => {
  const diff = [
    "diff --git a/m.py b/m.py",
    "@@ -1,8 +1,9 @@",
    " import os",
    "-def old_helper():",
    "-    return 1",
    "+async def new_helper():",
    "+    return 2",
    " ",
    " def keep():",
    "     return 3",
    "+LIMIT = 10",
  ].join("\n");
  assert.deepEqual(parseChangedFunctions(diff), [{ file: "m.py", functions: ["old_helper", "new_helper"] }]);
});

test("each file in a multi-file diff gets its own list, and files without hunks list none", () => {
  const diff = [
    "diff --git a/a.go b/a.go",
    "@@ -1,3 +1,4 @@",
    " func (s *Server) Start() error {",
    "+\tlog.Println(\"start\")",
    " \treturn nil",
    " }",
    "diff --git a/b.rs b/b.rs",
    "@@ -5,2 +5,3 @@",
    " pub async fn fetch(url: &str) {",
    "+    trace(url);",
    " }",
    "diff --git a/logo.png b/logo.png",
    "Binary files a/logo.png and b/logo.png differ",
  ].join("\n");
  assert.deepEqual(parseChangedFunctions(diff), [
    { file: "a.go", functions: ["Start"] },
    { file: "b.rs", functions: ["fetch"] },
    { file: "logo.png", functions: [] },
  ]);
});

test("a multi-line signature's closing parenthesis does not end the function", () => {
  const diff = [
    "diff --git a/m.py b/m.py",
    "@@ -1,6 +1,6 @@",
    " def long_one(",
    "     a,",
    " ) -> int:",
    "-    return a",
    "+    return a + 1",
  ].join("\n");
  assert.deepEqual(parseChangedFunctions(diff), [{ file: "m.py", functions: ["long_one"] }]);
});

test("an empty diff lists nothing", () => {
  assert.deepEqual(parseChangedFunctions(""), []);
});
