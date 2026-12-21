#!/usr/bin/env node
// A stand-in for the GitHub CLI so tests need no network or login.
// Every call is appended as one JSON line to $FAKE_GH_LOG.
// Every PR's head commit is `sha-<n>`. If $FAKE_GH_REBASE_PR is a PR number (and $FAKE_GH_LOG is set), that PR's head becomes
// `sha-<n>-new` from the second `gh pr list` call on, as if its author pushed between two night-mode cycles.
// If $FAKE_GH_STALL_PR is a PR number, `gh pr diff <that PR>` writes $FAKE_GH_STALL_MARKER and then hangs,
// which gives a test time to SIGKILL the process mid-step.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, `${JSON.stringify(args)}\n`);

const [group, action, number] = args;

function headSha(n) {
  const rebased = process.env.FAKE_GH_REBASE_PR === String(n) && process.env.FAKE_GH_LOG && existsSync(process.env.FAKE_GH_LOG);
  const lists = rebased
    ? readFileSync(process.env.FAKE_GH_LOG, "utf8").split("\n").filter((line) => line.startsWith('["pr","list"')).length
    : 0;
  return lists >= 2 ? `sha-${n}-new` : `sha-${n}`;
}

const PRS = [
  { number: 1, title: "Add retries to run_sync", isDraft: false },
  { number: 2, title: "Fix streaming timeout", isDraft: false },
  { number: 3, title: "Tidy docs", isDraft: false },
  { number: 4, title: "WIP: new provider", isDraft: true },
];

// PRs 1 and 2 both change the httpx dependency in pyproject.toml, so the Conflict Detector finds a dependency clash.
function pyprojectDiff(n) {
  if (n !== "1" && n !== "2") return [];
  return [
    "diff --git a/pyproject.toml b/pyproject.toml",
    "--- a/pyproject.toml",
    "+++ b/pyproject.toml",
    "@@ -20,3 +20,4 @@ dependencies = [",
    '     "pydantic>=2",',
    `+    "httpx>=0.2${n}",`,
    " ]",
  ];
}

function diffFor(n) {
  return [
    "diff --git a/pkg/agent.py b/pkg/agent.py",
    "index 111..222 100644",
    "--- a/pkg/agent.py",
    "+++ b/pkg/agent.py",
    "@@ -10,6 +10,7 @@ class Agent:",
    "     def run_sync(self, prompt):",
    "-        return self.run(prompt)",
    `+        result = self.run(prompt)  # pr ${n}`,
    "+        return result",
    " ",
    "     def other(self):",
    "         return None",
    ...pyprojectDiff(n),
    "",
  ].join("\n");
}

if (group === "pr" && action === "list") {
  process.stdout.write(JSON.stringify(PRS));
} else if (group === "pr" && action === "view") {
  const n = Number(number);
  const pr = PRS.find((item) => item.number === n);
  process.stdout.write(
    JSON.stringify({
      number: n,
      title: pr?.title ?? "unknown",
      url: `https://github.com/example/repo/pull/${n}`,
      headRefOid: headSha(n),
      files: [{ path: "pkg/agent.py", additions: 2, deletions: 1 }],
    }),
  );
} else if (group === "pr" && action === "diff") {
  if (process.env.FAKE_GH_STALL_PR === number && process.env.FAKE_GH_STALL_MARKER) {
    writeFileSync(process.env.FAKE_GH_STALL_MARKER, "stalled");
    await new Promise((resolve) => setTimeout(resolve, 120_000));
  }
  process.stdout.write(diffFor(number));
} else {
  process.stderr.write(`fake gh: unsupported command ${args.join(" ")}\n`);
  process.exit(1);
}
