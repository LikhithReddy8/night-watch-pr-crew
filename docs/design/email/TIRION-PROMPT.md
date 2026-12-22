Redesign the morning report (src/report.ts: buildReport, renderMarkdown, renderHtml) to match the
design prototype at ~/Desktop/code/night-shift-media/email-design/prototype.html and prototype.md
(screenshot: prototype.png). Use the prototype only as the visual/structure target: every number must be
computed from the Judge output, conflicts and cycle summaries, never hard-coded.

Order of sections:
1. Header: target, date, night window (start/end), one-line verdict sentence.
2. KPI tiles: PRs watched (with verdict split), major findings (and across how many PRs), conflicts
   (and number of clusters), coverage = PRs reviewed by both reviewers / total, model calls used / cap
   (and the cycle where the cap was hit).
3. "Start here": up to 5 PRs ordered by major-finding count, each with its top finding and file:line.
4. Conflict clusters: group same-function conflicts by identical PR set, one row per cluster, functions
   as chips, review order and reason (smallest diff first).
5. Coverage bar (ok / reviewed needs-look / not fully reviewed) and an honest note when the cap stopped
   reviews, with the suggestion to raise maxModelCallsPerNight.
6. Split "needs a look" into: reviewed (table), not reviewed (PR number links only), conflict-only. Then OK table.
7. Run health: per-cycle new vs reused reviews as bars, supervisor restarts, traces exported.
   Move infra lines (Studio interrupted, checkpoint saved, resuming) out of "What went wrong":
   summarise them as a count here.
8. Footer: what was not checked.

HTML must stay email-safe: table layout, 600px, inline CSS only, no script/style/flex/grid, no external
assets, every value escaped as now. Markdown: KPI line first, tables instead of bullet lists, under ~80 lines.
Keep the existing tests passing, add tests for cluster grouping, coverage counts and the cap-hit cycle.
Then rerun the reporter on .omega/night-watch/2026-12-22 and compare with the prototype.
