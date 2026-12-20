import assert from "node:assert/strict";
import { test } from "node:test";
import type { PrRecord } from "../src/collector.ts";
import { detectConflicts, incompletePrs } from "../src/conflicts.ts";

interface Edit {
  path: string;
  functions?: string[];
  lines?: number;
}

function pr(number: number, edits: Edit[], dependencies: string[] = [], extra: Partial<PrRecord> = {}): PrRecord {
  return {
    number,
    title: `PR ${number}`,
    url: `https://example.test/pull/${number}`,
    files: edits.map((edit) => ({ path: edit.path, additions: edit.lines ?? 5, deletions: 0, functions: edit.functions ?? [] })),
    filesMayBeTruncated: false,
    dependencyChanges: dependencies.map((name) => ({ file: "pyproject.toml", name })),
    collectedAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

test("the same function in the same file is a strong conflict, reviewed smallest PR first", () => {
  const conflicts = detectConflicts([
    pr(10, [{ path: "pkg/agent.py", functions: ["run_sync", "close"], lines: 90 }]),
    pr(11, [{ path: "pkg/agent.py", functions: ["run_sync"], lines: 12 }]),
    pr(12, [{ path: "pkg/agent.py", functions: ["run_sync"], lines: 40 }]),
  ]);
  const strong = conflicts.filter((conflict) => conflict.kind === "same-function");
  assert.equal(strong.length, 1, "close is changed by one PR only");
  assert.equal(strong[0]?.subject, "pkg/agent.py::run_sync");
  assert.deepEqual(strong[0]?.reviewOrder, [11, 12, 10]);
  assert.equal(
    strong[0]?.reason,
    "#10, #11, #12 all change run_sync in pkg/agent.py; review #11 first (smallest, 12 changed lines vs 40), then #12, #10",
  );
});

test("equal sizes are ordered by the older PR number", () => {
  const [conflict] = detectConflicts([
    pr(8, [{ path: "a.py", functions: ["f"], lines: 7 }]),
    pr(3, [{ path: "a.py", functions: ["f"], lines: 7 }]),
  ]);
  assert.deepEqual(conflict?.reviewOrder, [3, 8]);
  assert.match(conflict?.reason ?? "", /review #3 first \(same size as the next, 7 changed lines, and older\), then #8$/);
});

test("the same file with different functions is a weak overlap, and the same function is not also reported as weak for those PRs", () => {
  const conflicts = detectConflicts([
    pr(1, [{ path: "pkg/model.py", functions: ["load"] }]),
    pr(2, [{ path: "pkg/model.py", functions: ["save"], lines: 3 }]),
  ]);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]?.kind, "same-file");
  assert.equal(conflicts[0]?.subject, "pkg/model.py");
  assert.deepEqual(conflicts[0]?.reviewOrder, [2, 1]);
  assert.match(conflicts[0]?.reason ?? "", /^#1, #2 all edit pkg\/model\.py in different functions; review #2 first/);

  const strongOnly = detectConflicts([
    pr(1, [{ path: "pkg/model.py", functions: ["load"] }]),
    pr(2, [{ path: "pkg/model.py", functions: ["load"] }]),
  ]);
  assert.deepEqual(strongOnly.map((conflict) => conflict.kind), ["same-function"]);
});

test("a PR with no function data overlaps weakly with any other PR on the file, and the reason says the data is incomplete", () => {
  const conflicts = detectConflicts([
    pr(1, [{ path: "docs/index.md" }], [], { changedFunctionsError: "gh pr diff failed: HTTP 406" }),
    pr(2, [{ path: "docs/index.md" }]),
  ]);
  assert.equal(conflicts.length, 1);
  assert.match(conflicts[0]?.reason ?? "", /function data incomplete for #1/);
  assert.deepEqual(incompletePrs([pr(1, [], [], { changedFunctionsError: "x" }), pr(2, []), pr(3, [], [], { filesMayBeTruncated: true })]), [1, 3]);
});

test("the same dependency in two PRs is a dependency clash, even when they edit different files", () => {
  const first = pr(5, [{ path: "pyproject.toml", lines: 2 }], ["httpx"]);
  const second = pr(6, [{ path: "packages/b/pyproject.toml", lines: 30 }], ["httpx", "rich"]);
  second.dependencyChanges = [
    { file: "packages/b/pyproject.toml", name: "httpx" },
    { file: "packages/b/pyproject.toml", name: "rich" },
  ];
  const conflicts = detectConflicts([first, second]);
  const dependency = conflicts.filter((conflict) => conflict.kind === "dependency");
  assert.equal(dependency.length, 1, "rich is changed by one PR only");
  assert.equal(dependency[0]?.subject, "httpx");
  assert.deepEqual(dependency[0]?.reviewOrder, [5, 6]);
  assert.equal(
    dependency[0]?.reason,
    "#5, #6 all change the dependency httpx (packages/b/pyproject.toml, pyproject.toml); review #5 first (smallest, 2 changed lines vs 30), then #6",
  );
});

test("all three kinds together are sorted: same-function, then dependency, then same-file", () => {
  const conflicts = detectConflicts([
    pr(1, [{ path: "a.py", functions: ["f"] }, { path: "b.py", functions: ["x"] }], ["httpx"]),
    pr(2, [{ path: "a.py", functions: ["f"] }, { path: "b.py", functions: ["y"] }], ["httpx"]),
  ]);
  assert.deepEqual(
    conflicts.map((conflict) => `${conflict.kind}:${conflict.subject}`),
    ["same-function:a.py::f", "dependency:httpx", "same-file:b.py"],
  );
});

test("PRs that touch different things, a single PR, no PRs and lock files give no conflicts", () => {
  assert.deepEqual(
    detectConflicts([
      pr(1, [{ path: "a.py", functions: ["f"] }, { path: "uv.lock" }], ["httpx"]),
      pr(2, [{ path: "b.py", functions: ["g"] }, { path: "uv.lock" }], ["rich"]),
    ]),
    [],
  );
  assert.deepEqual(detectConflicts([pr(1, [{ path: "a.py", functions: ["f"] }])]), []);
  assert.deepEqual(detectConflicts([]), []);
});

test("PRs saved before dependency data existed are handled", () => {
  const old = pr(1, [{ path: "a.py", functions: ["f"] }]);
  delete old.dependencyChanges;
  assert.equal(detectConflicts([old, pr(2, [{ path: "a.py", functions: ["f"] }])]).length, 1);
});
