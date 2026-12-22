# Night Watch: a PR review crew that works the night shift

Platform teams get PRs from many requirements at once. Each is reviewed alone, so two PRs rewrite the
same function differently, and packages get added without anyone researching them.

**Night Watch** is a small team of AI agents that reads every open PR overnight, looks *across* PRs for
conflicts and overlap, reviews each one, benchmarks it before and after, opens small stacked fix PRs,
and leaves a short, honest morning report. A human does one review and merges.

Built for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift)
(Dec 17 to 23, 2026). Team id: `TXWGVB`.

> Status: work in progress. Everything below is the plan until the matching section says otherwise.
> Design, the Omega workflow and what is built vs planned: [ARCHITECTURE.md](ARCHITECTURE.md).

## The crew

| Agent | Job |
|---|---|
| Collector | Fetches open PRs, diffs and the functions each one touches |
| Conflict Detector | Finds PRs that change the same function or add competing packages, and says which to review first |
| Reviewer: Correctness | Functionality and correctness findings |
| Reviewer: Security + Observability | Security fixes, missing logs and metrics |
| Dependency Scout | Checks new packages: maintenance, known vulnerabilities, license, alternatives |
| Benchmarker | Runs the same benchmark on base and PR head, reports the change |
| Judge | Keeps only findings whose quoted line is in the saved diff, merges them with the conflicts, gives each PR a verdict (ok, needs-look, blocking) with its reason and evidence. Makes no model call |
| Fixer | Opens stacked PRs for small, mechanical fixes and small bug or feature asks. Never merges |
| Reporter | One-screen morning report (`runs/<date>/morning-report.md` and `.html`): blocking, needs a look, ok, conflicts, what went wrong, what was not checked. Optional GitHub Issue on our own repo, off by default |

## How it uses the three required tools

See [docs/judging-map.md](docs/judging-map.md) for the feature-by-feature map with evidence links.

- **Tirion** builds the project (custom subagents, `/review`, worktrees, Vortex) and runs headless as
  the Fixer's worker.
- **Omega** runs the crew: checkpointed workflow, durable queue and workers, schedule, handoffs,
  approvals, spend budgets, memory, traces.
- **SonarQube Cloud** gates `main`, and its findings feed the Judge.

## How this was built (AI tools used)

- **Tirion** is the main build tool. The project's source code is written in Tirion sessions.
- **Claude Code** was used for research, setup and planning only (reading docs, choosing the target repo,
  repo scaffolding, config). It did not write the project's source code. Any exception is listed here.
- **Gemini (Google Antigravity CLI)** made a design prototype of the morning-report email from the 2026-12-22 night's
  real numbers: [docs/design/email/](docs/design/email/). It is a static mockup only, not project source; the reporter
  that renders the email is written in Tirion.
- Model used inside Tirion: Claude Sonnet 5.5 via the Claude plan.

## Run it

Phase 1 (Collector) works today. It needs Node 22.18+ and the GitHub CLI (`gh auth login`).

```bash
npm install
npm run collect                       # uses night-watch.config.json
npm run collect -- --date 2026-12-20  # same date = resume that night
npm test
```

Change `"target"` in `night-watch.config.json` to watch any other repo. Checkpoints and per-PR data go to
`.omega/night-watch/<date>/`; the readable log goes to `runs/night-<date>.log`. Kill the process with SIGKILL and
run the same command again: it resumes from the last checkpoint and does not re-fetch PRs already saved.

### The model: your Claude plan, no API key needed

The reviewers call a model through Omega's Claude Code route. By default (`"reviewProvider": "claude-code"`) they run your own
`claude` binary as `claude -p --output-format json` and use its sign-in, so a Claude plan is enough. Install Claude Code and
run `claude` once to sign in. Night Watch never reads or forwards your Claude credential. `claude` gets no tools: only the prompt
goes in and only the JSON answer is read.

```json
{ "reviewProvider": "claude-code", "claudeModel": "sonnet", "maxModelCallsPerNight": 120 }
```

If `claude` reports a usage or rate limit, the run logs `paused: plan limit`, waits with backoff and resumes the same step, so a
long night survives the limit. An API key is optional: set `"reviewProvider": "api"`, `"reviewModel": "anthropic:claude-sonnet-4-6"`,
`maxSpendUsd` and (if Omega has no built-in price) `modelPrice`, and export the vendor's key variable.

The morning report is written to `runs/<date>/morning-report.md` and `morning-report.html`. To also post it as one
GitHub Issue on our own repository, pass `--issue owner/repo` (never the watched repo; off unless given).

### Email the morning report (optional)

Off by default. To get the report by email, set `"emailEnvFile"` in `night-watch.config.json` to a file **outside this
repository**, for example `"emailEnvFile": "~/.trading-agent/.env"`. The file holds three lines:

```
SMTP_USER=you@gmail.com
SMTP_APP_PASSWORD=your app password (spaces are stripped)
REPORT_TO=you@example.com
```

The mail goes through `smtp.gmail.com:465` (SMTP over SSL, certificate checked) with the HTML report as the HTML part and
the Markdown as the text part. Subject: `Night Watch morning report <date> - <target>`; sender name: `Night Watch`.

Credentials stay outside the repo: the file is read only at the moment of sending, and no value from it is logged, saved,
checkpointed or committed (errors are redacted against its values). Sending is its own checkpointed step, so a resume
never sends the mail twice. If a send fails, the failure is logged and the night still succeeds; the next run tries again.

### Night mode: the crew all night

```bash
npm run night -- --hours 6 --every 60m      # or: node src/cli.ts night --hours 6 --every 60m
```

(also as config: `nightHours`, `cycleMinutes`). Each cycle is its own Omega run: Collector, Conflict Detector, Reviewers, Judge,
Reporter. After the first, a cycle sends only PRs that are new or whose head commit changed to the model and reuses the earlier
findings for the rest. `maxModelCallsPerNight` (or the spend cap) covers the whole night. After every cycle a heartbeat line goes to
`runs/<date>/run.log` and the morning report is overwritten; the email, if configured, goes out once, after the last cycle. State is
checkpointed per cycle and per stage, so a SIGKILL resumes in the same cycle at the same step.

The Dependency Scout, Benchmarker and Fixer are planned.

## Running the 6-hour night

```bash
scripts/night-supervisor.sh --date 2026-12-22 --hours 6 --every 60m   # all three optional
```

It starts Omega Studio (loopback, port 4318; URL logged), runs `night-watch night` under `caffeinate -dis`, restarts it after 30s
if it exits non-zero (up to 20 times, resuming from the checkpoint), then exports the traces and stops Studio.
Logs: `runs/<date>/run.log` (supervisor and night) and `runs/<date>/studio.log`. Report: `runs/<date>/`. Traces: `runs/<date>/omega-traces/`.

Kill-and-resume test: start it, wait for the first heartbeat in `run.log`, run `pkill -9 -f "src/cli.ts night"`, and watch `run.log`:
it logs the restart, waits 30s and continues in the same cycle at the same step.

## Watch it in Omega Studio

Omega Studio (`omega dev`, from `@future-agi/omega`, Node 22.18+) lists each crew member as a workflow and shows its
graph, runs, checkpoints and history. `omega.studio.json` names the entries (Collector, Conflict Detector, Reviewers, Judge, Reporter)
and `src/studio.ts` defines them; each runs the real stage.

```bash
npm install
# Start Studio. The demo config points the stages at the fake `gh` used by the tests, so no login or network is needed.
NIGHT_WATCH_CONFIG=docs/evidence/demo.config.json NIGHT_WATCH_DATE=2026-01-02 npx omega dev --project . --no-open --reload off --port 4318
# In another terminal: open the link with the key, or call the API.
echo "http://127.0.0.1:4318/#t=$(cat .omega/studio.key)"
KEY=$(cat .omega/studio.key)
curl -s -H "Authorization: Bearer $KEY" http://127.0.0.1:4318/studio/v1/entries
curl -s -H "Authorization: Bearer $KEY" http://127.0.0.1:4318/studio/v1/entries/collector/graph
# Run every stage once and save what Studio answers under docs/evidence/studio/
node scripts/studio-evidence.mjs 4318
```

For the real target, leave `NIGHT_WATCH_CONFIG` unset (it defaults to `night-watch.config.json`, so `gh` must be logged
in). `NIGHT_WATCH_DATE` names the night; the same date resumes that night. Saved responses are in
[docs/evidence/studio/](docs/evidence/studio/): `entries.json`, one `graph-<id>.json`, `run-<id>.json`,
`checkpoints-<id>.json`, `history-<id>.json` and `runs.json`.

## License

Apache-2.0
