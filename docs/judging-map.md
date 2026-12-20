# Judging map

How each part of the rubric is met, with the evidence a judge can open. Rows are updated as work lands.
Status: `planned`, `built`, `proven` (evidence exists in the repo).

## Tirion and SonarQube (25)

| Feature | Where it shows | Status |
|---|---|---|
| Project built in Tirion sessions | commit trailers, `docs/evidence/tirion-sessions/`, demo video | planned |
| Custom subagents in `.tirion/agents/` | one per crew role | planned |
| Vortex Guide / Verify / Solve on our Sonar project | screenshots in `docs/evidence/vortex/` | planned |
| `/review --fix` on our own PRs | PR history | planned |
| Worktree per Fixer job | Fixer code, run log | planned |
| Tirion headless as the Fixer's worker | `runs/` log lines | planned |
| `/cost` and `/limits cap` | `docs/evidence/cost/` | planned |
| Quality gate passing on `main` | SonarQube Cloud link | planned |

## Omega (25)

| Feature | Where it shows | Status |
|---|---|---|
| Clear agent roles and handoffs | crew table in README, workflow definition | planned |
| Checkpointed workflow, resume after SIGKILL | pull-the-plug section of the demo, `runs/` log | planned |
| Durable queue and workers, stale recovery | `runs/` log | planned |
| Nightly schedule | schedule file, `runs/` log | planned |
| Idempotent side effects (no duplicate comments after resume) | test plus log | planned |
| Verified task tree in the Judge | Judge code, eval suite | planned |
| Approval inbox for risky actions | CLI transcript in demo | planned |
| Spend budget and token governor | `runs/` log, `docs/evidence/cost/` | planned |
| Memory across nights | second-night report referencing the first | planned |
| Readable long-run log | `runs/night-1.log` | planned |

## Work together (20)

Omega supervises Tirion running headless as the Fixer; SonarQube Vortex checks the change Tirion writes; the
Judge reads Sonar findings. One flow, three tools.

## Would a real team leave it running (20)

Narrow, safe by default (never merges, size-capped fixes, approvals), honest report, cost shown, target repo
is a config value so it works on any repo.

## Demo (10) and bonuses

- Demo video of 3 minutes or less: Tirion building, agents working, pull-the-plug test.
- Best Morning Report: one screen, grouped by state, admits what went wrong.
- Social posts on X and LinkedIn tagging @SonarSource, @FutureAGI_, @WeMakeDevs.
- Star https://github.com/future-agi/omega for the HomeView draw.
