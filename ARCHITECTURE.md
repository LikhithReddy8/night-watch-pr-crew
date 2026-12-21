# Architecture

Night Watch is a crew of agents that reviews every open PR on a target repo overnight. This page says what exists
(**built**: Phase 1 and the Conflict Detector) and what is still a plan (**planned**). Nothing marked planned is in the code yet.

## The crew and its handoffs

```mermaid
flowchart TD
    GH[("GitHub target repo<br/>read with gh")]:::built
    COL["Collector<br/>PRs, files, changed functions"]:::built
    CD["Conflict Detector<br/>same function, same file, same dependency"]:::built
    RC["Reviewer: Correctness"]:::built
    RS["Reviewer: Security + Observability"]:::built
    DS["Dependency Scout<br/>new packages"]:::planned
    BM["Benchmarker<br/>base vs PR head"]:::planned
    SQ[("SonarQube Cloud<br/>quality gate and issues")]:::planned
    JG["Judge<br/>keeps backed findings, verdict per PR"]:::built
    FX["Fixer<br/>stacked fix PRs, never merges"]:::planned
    RP["Reporter<br/>one-screen morning report"]:::built
    DISK[("Disk<br/>.omega/night-watch and runs/")]:::built

    GH -->|gh pr list, view, diff| COL
    COL -->|collected.json| CD
    COL --> RC
    COL --> RS
    COL --> DS
    COL --> BM
    CD -->|review order, conflicts| JG
    RC -->|findings| JG
    RS -->|findings| JG
    DS -->|package verdicts| JG
    BM -->|before and after numbers| JG
    SQ -->|issues| JG
    JG -->|approved small fixes| FX
    JG -->|verdicts| RP
    FX -->|stacked PR links| RP
    COL -.->|checkpoints, per-PR files, log| DISK
    CD -.->|conflicts.json, checkpoint, log| DISK
    JG -.->|judge.json, judgments, checkpoint, log| DISK
    RP -.->|morning report| DISK

    classDef built fill:#d4edda,stroke:#2e7d32,color:#000
    classDef planned fill:#fff3cd,stroke:#b58900,stroke-dasharray: 5 5,color:#000
```

Green, solid border: built (Phase 1, then the Conflict Detector). Yellow, dashed border: planned.

| Role | Status | Input | Output |
|---|---|---|---|
| Collector | built | target repo name from config | one JSON file per PR, then `collected.json` |
| Conflict Detector | built | `collected.json` | `conflicts.json`: conflicts with a review order and a one-line reason each |
| Reviewer: Correctness | built | one PR's diff | `reviews/<pr>.correctness.json`: findings with a quoted diff line each |
| Reviewer: Security + Observability | built | one PR's diff | `reviews/<pr>.security-observability.json`: findings with a quoted diff line each |
| Dependency Scout | planned | dependency changes in a PR | per-package verdicts with sources |
| Benchmarker | planned | base commit and PR head | before and after numbers |
| Judge | built | the reviewers' findings, saved diffs, `conflicts.json` | `judge.json`: a verdict per PR (`ok`, `needs-look`, `blocking`) with reason and evidence |
| Fixer | planned | Judge-approved small fixes | stacked PRs (never merges) |
| Reporter | built | `judge.json`, `conflicts.json`, the run log | `runs/<date>/morning-report.md` and `.html`; optionally one GitHub Issue on our own repo |

Each role already has a subagent definition in `.tirion/agents/` for use in later phases. Those files are
instructions only; nothing runs them yet. The built Conflict Detector is plain code in `src/conflicts.ts`, not a
subagent, and calls no model.

## The Conflict Detector (built)

The stage after the Collector (`src/detector.ts`, `src/conflicts.ts`). It reads `collected.json` and finds three kinds
of conflict:

| Kind | Meaning | Strength |
|---|---|---|
| `same-function` | two or more PRs change the same function in the same file | strong |
| `dependency` | two or more PRs touch the same package in `pyproject.toml`, `package.json` or `requirements*.txt` | medium |
| `same-file` | PRs edit the same file but no function in common | weak |

Each conflict lists the PRs in review order with a one-line reason. The smaller PR (added plus removed lines) goes
first, because it is quicker to review and the bigger ones rebase on it; equal sizes go oldest first. Conflicts are sorted
strong first. Lock files are ignored.

The Collector now also records `dependencyChanges` per PR, read from the added and removed lines of package files in the
diff (`src/deps.ts`). Like the function parser it works line by line, so it can mistake a bare quoted word in a
`pyproject.toml` list for a package. PRs whose diff was refused or whose file list hit the cap are listed in
`incompletePrs` in `conflicts.json`, because conflicts involving them can be missed.

The stage is one Omega workflow (`input`, `detect`, `final`) with its own checkpoint, `detect.checkpoint.json`, handled
by the same resume logic as the Collector's stages. `src/night.ts` runs the Collector and then the detector. After a
SIGKILL inside the detector, a restart makes no `gh` call, resumes the detector from its checkpoint and runs detection
once more; after it finished, a restart skips it.

## The Judge (built)

The stage after the reviewers (`src/judging.ts` holds the rules, `src/judge.ts` the stage). It makes no model call and
no `gh` call: it reads only files the earlier stages saved (`collected.json`, `conflicts.json`, `reviews/`, `diffs/`).

- **A finding is kept only if its quoted line is in the saved diff**, the exact text the reviewers saw. The quote must be an
  added or context line (a removed line or a file header does not count). It must be a whole line, or at least 12
  characters that are part of a line or of lines in a row. Spacing is ignored. A finding whose quote is real but sits in
  another file than the one it names is kept, with a note. Anything else is dropped and listed with its reason
  (`quote-not-in-diff`, `no-saved-diff`, `no-quote`), so the report can say what was dropped.
- **Duplicates are merged**: findings that quote the same line of the same file become one, with the highest severity and
  every reviewer's id. Observability and missing-test findings are capped at `major`.
- **Verdicts**: `blocking` if a kept finding is a blocker. Otherwise `needs-look` if a kept finding is major, if the PR is in
  a same-function or dependency conflict, or if it was not fully reviewed (a reviewer has no saved review or a failed one, or
  the diff was cut at `maxDiffChars`). Otherwise `ok`. A PR no reviewer reviewed is never `ok`. A same-file conflict is a note only.
  Each verdict carries `reason` (one line), every reason, the kept findings with their quote and its line in the saved diff,
  the dropped findings, the conflicts and the review coverage.
- **Not used yet**: Dependency Scout verdicts, benchmark numbers and SonarQube issues. The report says so.

One Omega workflow (`input`, one `judge-<pr>` step per PR, `verdicts`, `final`) with its own checkpoint,
`judge.checkpoint.json`, handled by `runStage` like the reviewers'. Each PR's verdict is saved to `judgments/<pr>.json`,
the source of truth: after a SIGKILL a restart skips the PRs already judged, judges the interrupted one again, and then
writes `judge.json`. `test/judge.test.ts` kills a real child process inside the Judge and counts calls.

## The Reporter (built)

The last stage (`src/report.ts` builds and renders, `src/reporter.ts` is the stage). It reads `judge.json`,
`conflicts.json`, the spend file and the run log, and writes two files in `runs/<date>/`:

- `morning-report.md`: groups Blocking, Needs a look and OK, then Conflicts, What went wrong (reviewers that failed or did not
  run, plus problem lines from the run log) and Not checked. One line per PR, with at most three findings under a PR that needs attention.
- `morning-report.html`: the same content as one page with its style inline, a Content-Security-Policy that allows nothing
  else, no script and no external file.

PR titles, file names and quotes are untrusted text: they are cleaned to one line and escaped, and a PR link is shown only
if it is `https`. The report stage has its own checkpoint (`report.checkpoint.json`).

**GitHub Issue (off by default).** `npm run collect -- --issue owner/repo` posts the Markdown report as one issue on that
repository, which must be our own and not the watched one (refused if it is the target). It is a second workflow with its own
checkpoint (`report-issue.checkpoint.json`), so turning it on after the report was written still works. `report-issue.json`
records the issue, and before creating one the stage looks for an issue with the same title, so a restart does not post twice
(a kill between the create and the saved record is covered only as far as GitHub's search has already indexed the issue).
If `gh issue create` fails, the stage fails and a restart tries again.

**Email (off by default).** With `emailEnvFile` set in the config (a file outside the repo with `SMTP_USER`, `SMTP_APP_PASSWORD`,
`REPORT_TO`), the report is mailed over SMTP on `smtp.gmail.com:465` with TLS (`src/email.ts`, on `node:tls`, no new
dependency): HTML part and Markdown text part. It is a third workflow, `report-email`, with its own checkpoint. The env file is read
only inside the send step; nothing from it is logged, saved or checkpointed (`report-email.json` holds only a time and a recipient
count), and errors are redacted against its values. A failed send is logged and does not fail the night; the next run retries.

## The Omega workflow (built)

A night runs as three Omega workflows (`list` and `collect` for the Collector, `detect` for the Conflict Detector). The
Collector's two are described first; the detector's is in its own section above. The Collector runs as two Omega workflows (`@future-agi/omega-core`, `defineWorkflow` plus `AgentWorkflowRunner`).
Every step is a tool step, so no model is called and Phase 1 needs no API key.

```mermaid
flowchart LR
    subgraph S1["Stage list"]
        I1[input] --> L[list<br/>gh pr list] --> O1[final]
    end
    subgraph S2["Stage collect, built from the list"]
        I2[input] --> P1["pr-N1<br/>view + diff"] --> P2["pr-N2"] --> PN["pr-Nk"] --> O2[final]
    end
    O1 -->|open-prs.json| I2
    classDef built fill:#d4edda,stroke:#2e7d32,color:#000
    class I1,L,O1,I2,P1,P2,PN,O2 built
```

- **Stage `list`** has one step, `list`. It saves the open non-draft PR numbers to `open-prs.json`.
- **Stage `collect`** is built from that list: one tool step per PR, chained in order. The graph is rebuilt the same
  way on every start, because `open-prs.json` is saved before the stage runs.
- Steps run one per superstep, and Omega takes a checkpoint after each superstep.
- The runner's `onEvent` handler is awaited before the next step starts. It writes the checkpoint to
  `<stage>.checkpoint.json` through a temp file and a rename, so a kill during the write leaves the previous
  checkpoint whole.

### Resume after SIGKILL

On start, each stage looks for its checkpoint file:

1. No checkpoint: run the stage from the start.
2. Checkpoint in phase `finished`: skip the stage and log that it was skipped.
3. Any other checkpoint: call `runner.resume` from it. Steps the checkpoint lists as finished do not run again.

The step that was running when the process died runs once more. To keep that from costing a fetch, the
`collect_pr` tool also checks for `prs/<number>.json` first. That file is the source of truth, so a PR saved just
before the kill, but before its checkpoint, is still not fetched again.

Omega's own tool journal is switched off (`journal: false`), because the per-PR files already give idempotence and
the journal would refuse to re-run the in-flight step. `test/collector.test.ts` kills a real child process with
SIGKILL mid-PR and checks the `gh` call counts after the restart.

## Where state and logs live

| Path | What | Committed |
|---|---|---|
| `night-watch.config.json` | `target` (`owner/repo`), `maxPrs`, `stateDir`, `runsDir`, `ghBin`, and for the reviewers `reviewProvider`, `claudeModel`, `maxModelCallsPerNight`, `reviewModel`, `maxSpendUsd`, `modelPrice`, `maxDiffChars` | yes |
| `.omega/night-watch/<date>/diffs/<pr>.diff`, `reviews/`, `review.checkpoint.json`, `review-calls.json` or `review-spend.json`, `review.pause.json` | the reviewers' diffs, findings, checkpoint, usage counter and any saved plan-limit pause | no |
| `.omega/night-watch/<date>/open-prs.json` | the PR list for the night | no (ignored) |
| `.omega/night-watch/<date>/list.checkpoint.json` | latest checkpoint of the `list` stage | no |
| `.omega/night-watch/<date>/collect.checkpoint.json` | latest checkpoint of the `collect` stage | no |
| `.omega/night-watch/<date>/prs/<number>.json` | one PR: title, url, files, changed functions | no |
| `.omega/night-watch/<date>/collected.json` | all PRs of the night, written at the end | no |
| `.omega/night-watch/<date>/detect.checkpoint.json` | latest checkpoint of the `detect` stage | no |
| `.omega/night-watch/<date>/conflicts.json` | the Conflict Detector's output, next to the PR data | no |
| `.omega/night-watch/<date>/judge.checkpoint.json` | latest checkpoint of the `judge` stage | no |
| `.omega/night-watch/<date>/judgments/<number>.json` | one PR's verdict, saved as soon as it is judged | no |
| `.omega/night-watch/<date>/judge.json` | every verdict with reason and evidence | no |
| `.omega/night-watch/<date>/report.checkpoint.json`, `report-issue.checkpoint.json`, `report-issue.json` | the Reporter's checkpoints and the issue record | no |
| `runs/<date>/morning-report.md`, `morning-report.html` | the morning report | yes |
| `runs/night-<date>.log` | readable log, one line per step | yes (`!runs/*.log` in `.gitignore`) |

A night is named by its date (`--date YYYY-MM-DD`, default today). Running the same date again resumes that night;
a new date starts a new one.

Log lines look like `2026-12-20T09:47:27.835Z [collector] found 3 open non-draft PRs: #18818 #18836 #18848`. The
log file is appended with a synchronous write per line, so a line is on disk before the next step starts.

## How `gh` fits

`src/gh.ts` runs the GitHub CLI with `execFile` (no shell). The Collector uses three commands, all read-only:

- `gh pr list --repo <target> --state open --draft=false --limit <maxPrs> --json number,title,isDraft`
- `gh pr view <n> --repo <target> --json number,title,url,files,headRefOid`
- `gh pr diff <n> --repo <target>`

Changed functions come from the diff text (`src/diff.ts`): it follows `def`, `class`, `function`, `fn` and `func`
lines through each hunk, starting from the function context git prints on the `@@` line. It is a heuristic. It can
miss or misattribute functions, and it lists none for changes outside a function. A PR whose diff GitHub refuses
(very large diffs) is still saved, with `changedFunctionsError` set. `gh pr view` caps files at 100; a PR at the cap
gets `filesMayBeTruncated: true`. Tests swap in a fake `gh` (`test/fixtures/fake-gh.mjs`), so they need no network.

## The reviewers (built)

`src/reviewer.ts`, `src/review.ts`, `src/model.ts`, `src/claude.ts`. For every collected PR, the Correctness reviewer and then the
Security + Observability reviewer each make one model call. One Omega workflow (`review`), one tool step per (PR, reviewer),
checkpointed to `review.checkpoint.json`. The PR's diff is fetched once, cut at `maxDiffChars` and saved to `diffs/<pr>.diff`,
so the Judge can later check each finding's quoted line against exactly the text the model saw. The diff goes into the prompt
as untrusted data; the model's answer is parsed strictly (bad items are counted and dropped, fields are cleaned and capped).

**The model is the user's Claude plan; an API key is optional.** Config `reviewProvider` picks the route:

| `reviewProvider` | How the model is reached | Limit |
|---|---|---|
| `claude-code` (default) | The user's own unmodified `claude` binary, run as `claude -p --output-format json` through `runClaudeCodeWorker` from `@future-agi/omega-code-worker-adapter` (Omega's Claude Code route). It uses the sign-in `claude` already has. This code never reads, copies or forwards a Claude credential, and never calls the Anthropic API. The adapter removes `ANTHROPIC_API_KEY` from `claude`'s environment. | `maxModelCallsPerNight` (default 120). A dollar cap means nothing on a plan. |
| `api` | An Omega provider for `reviewModel` (`vendor:model`, key from the vendor's environment variable), behind an Omega spend ledger. | `maxSpendUsd` (default 2), checked before each call; `modelPrice` is needed when Omega has no built-in price. |

**No tools for `claude`.** Only the prompt goes in on standard input and only the JSON result is read. `claude` runs with
`--permission-mode dontAsk` (every tool call is denied), `--max-turns 1`, in an empty folder inside the night's data folder.
If it tries a tool anyway, the run is reported as refused and that review is marked `error`; nothing is edited.

**Plan limits.** When `claude` reports a usage or rate limit (wording such as `usage limit`, `rate limit`, `429`, `overloaded`),
the reviewer saves `review.pause.json` next to the stage checkpoint, logs `paused: plan limit ...`, waits (doubling from
`planLimitBackoffMs`, or until the reset time `claude` names), and tries the same step again. A call paused longer than
`planLimitMaxWaitMs` (default 6 hours) in total is given up and no more calls are made that night; those PRs stay unreviewed and
the log says so. After a SIGKILL during a pause, the restart reads `review.pause.json`, waits out what is left and resumes the
same step. Attempts refused by a limit do not count toward `maxModelCallsPerNight`.

**Resume.** A review saved before a kill is never paid for again (`reviews/<pr>.<reviewer>.json` is the source of truth). The call
count (`review-calls.json`) or the spend (`review-spend.json`) is saved after every call, so a restart continues under the same
cap. A PR a cap refused has no review file; a failed call or unusable answer is saved with `status: "error"`.

`test/claude.test.ts` and `test/reviewer.test.ts` use a fake `claude` (`test/fixtures/fake-claude.mjs`) and a fake API model; the
real ones are never called. They include SIGKILL inside a call and SIGKILL during a plan-limit pause.

## Night mode (built)

`src/night-mode.ts`, started by `night-watch night --hours 6 --every 60m` (config `nightHours`, `cycleMinutes`). A night is a list of
cycles; cycle *n* starts at `start + (n-1) * every`. Each cycle is one Omega workflow (`cycle-<n>`, steps collect, detect, review,
judge, report, heartbeat) with its own checkpoint `cycles/<n>/cycle.checkpoint.json`; the stages inside keep their own checkpoints in
the cycle's folder `.omega/night-watch/<date>/cycles/<n>/<date>/`.

- **Reuse.** In cycle *n* > 1, a PR whose `headSha` (from `gh pr view ... headRefOid`) equals the one in cycle *n-1* keeps that cycle's
  finished reviews and saved diff; only new or changed PRs, and reviews that failed, go to the model.
- **Night-wide cap.** The call count (`review-calls.json`) or spend (`review-spend.json`) and any saved plan-limit pause live in the
  night's own folder, not the cycle's, so the cap covers all cycles.
- **Heartbeat.** After each cycle one line goes to `runs/<date>/run.log`: cycle, PRs seen, new reviews, calls used, verdict counts.
  The morning report is rewritten after every cycle; the email and any issue go out only after the last.
- **Resume.** `night.json` keeps the start time. After a SIGKILL a finished cycle is skipped and the running cycle resumes at its step
  (`test/night-mode.test.ts` kills inside cycle 2).

## How the SonarQube MCP tools fit

- **Today:** SonarQube Cloud (org `likhithreddy8`, project `LikhithReddy8_night-watch-pr-crew`) is the quality gate
  for this repo. During development, the SonarQube MCP tools in Tirion are used to read the project's issues and
  quality gate status after each push.
- **Planned:** the Judge reads Sonar issues through the same MCP tools (its subagent file already lists them) and
  uses them as one kind of check that backs a finding.

## Phases

| Phase | Scope | Status |
|---|---|---|
| 1 | Config, Collector, checkpointed Omega workflow, run log, kill-and-resume test | built |
| 2a | Conflict Detector with its own checkpoint, `conflicts.json`, kill-and-resume test | built |
| 2b-1 | Reviewers (Claude plan route or API), call cap or spend cap, plan-limit pause, kill-and-resume tests | built |
| 2c | Judge and Reporter, each with its own checkpoint; Judge kill-and-resume test | built |
| 2b and later | Dependency Scout, Benchmarker, Fixer, schedule | planned |
