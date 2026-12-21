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
| Judge | Keeps only findings backed by a check, sets severity, gives each PR a verdict |
| Fixer | Opens stacked PRs for small, mechanical fixes and small bug or feature asks. Never merges |
| Reporter | One-screen morning report: ready, needs fixes, conflicts, needs a decision |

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

The rest of the crew is planned.

## Watch it in Omega Studio

Omega Studio (`omega dev`, from `@future-agi/omega`, Node 22.18+) lists each crew member as a workflow and shows its
graph, runs, checkpoints and history. `omega.studio.json` names the entries (Collector, Conflict Detector, Reviewers)
and `src/studio.ts` defines them; each runs the real stage. Judge and Reporter get an entry when they land.

```bash
npm install
# Start Studio. The demo config points the stages at the fake `gh` used by the tests, so no login or network is needed.
NIGHT_WATCH_CONFIG=docs/evidence/demo.config.json NIGHT_WATCH_DATE=2026-01-02 npx omega dev --project . --no-open --port 4318
# In another terminal: open the link with the key, or call the API.
echo "http://127.0.0.1:4318/#t=$(cat .omega/studio.key)"
KEY=$(cat .omega/studio.key)
curl -s -H "Authorization: Bearer $KEY" http://127.0.0.1:4318/studio/v1/entries
curl -s -H "Authorization: Bearer $KEY" http://127.0.0.1:4318/studio/v1/entries/collector/graph
# Run every stage once and save what Studio answers under docs/evidence/studio/
node scripts/studio-evidence.mjs http://127.0.0.1:4318
```

For the real target, leave `NIGHT_WATCH_CONFIG` unset (it defaults to `night-watch.config.json`, so `gh` must be logged
in). `NIGHT_WATCH_DATE` names the night; the same date resumes that night. Saved responses are in
[docs/evidence/studio/](docs/evidence/studio/): `entries.json`, one `graph-<id>.json`, `run-<id>.json`,
`checkpoints-<id>.json`, `history-<id>.json` and `runs.json`.

## License

Apache-2.0
