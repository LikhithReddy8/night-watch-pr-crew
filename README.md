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

The rest of the crew is planned.

## License

Apache-2.0
