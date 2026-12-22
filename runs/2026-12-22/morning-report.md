# Night Watch morning report: 2026-12-22

Target `pydantic/pydantic-ai`. 40 PRs: 0 blocking, 30 need a look, 10 ok. 52 findings backed by the diff, 0 dropped because their quote is not in it.

## Blocking (0)

None.

## Needs a look (30)

- [#19262](https://github.com/pydantic/pydantic-ai/pull/19262) Make \`test\_shell\_passthrough\_holds\_fork\_output\` wait on fork events instead of timed polls: not reviewed: no reviewer has a review saved for this PR
- [#19263](https://github.com/pydantic/pydantic-ai/pull/19263) Stop an \`Agent37Sandbox\` command whose stop arrives before its supervisor listens: not reviewed: no reviewer has a review saved for this PR
- [#19268](https://github.com/pydantic/pydantic-ai/pull/19268) Publish the \`Shell\` job handle atomically and make it the wrapper start signal in the \`sh\` and PowerShell launchers: 1 major finding backed by a quoted diff line: No test covers the new \`unpublished\` / exit 125 path in the sh launcher
  - major in src/pydantic\_ai\_harness/pydantic\_ai\_harness/shell/\_jobs.py:299: No test covers the new \`unpublished\` / exit 125 path in the sh launcher `echo "$pid $group" > "$dir/handle.tmp" && mv "$dir/handle.tmp" "$dir/handle" || {{ echo unpublished; exit 125; }}`
  - minor in src/pydantic\_ai\_harness/pydantic\_ai\_harness/shell/\_powershell.py: Handle-publish failures are swallowed with no cause recorded `} catch { Start-Sleep -Milliseconds 20 }`
  - minor in src/pydantic\_ai\_harness/pydantic\_ai\_harness/shell/\_powershell.py:186: PowerShell retry and give-up path is only checked by string inspection ``if ($try -eq 100) { [Console]::Out.Write("`nunpublished`n"); exit 125 }``
- [#19271](https://github.com/pydantic/pydantic-ai/pull/19271) \[tool-search\] Replay hosted tool search arguments as \`paths\` on OpenAI Responses: same-function conflict with \#19273 on pydantic\_ai\_slim/pydantic\_ai/models/openai/\_responses\_model.py::\_instance\_profile\_defaults
- [#19273](https://github.com/pydantic/pydantic-ai/pull/19273) Send back \`openai\_background\` reasoning that has no summary, so the next request doesn't fail with a 400: same-function conflict with \#19271 on pydantic\_ai\_slim/pydantic\_ai/models/openai/\_responses\_model.py::\_instance\_profile\_defaults
  - minor in pydantic\_ai\_slim/pydantic\_ai/models/openai/\_responses\_model.py: Unparseable \`completed\_at\` is swallowed without a log `except ValueError:`
  - minor in pydantic\_ai\_slim/pydantic\_ai/models/openai/\_responses\_model.py: Expired background replay drops IDs, reasoning and tool outputs silently `return completed is None or _now_utc() - completed >= timedelta(minutes=5)`
  - minor in pydantic\_ai\_slim/pydantic\_ai/models/openai/\_responses\_model.py:3283: A completion time without a timezone is treated as expired, so fresh reasoning is dropped `if completed is not None and completed.tzinfo is None:`
  - …and 1 more findings, see judge.json
- [#19274](https://github.com/pydantic/pydantic-ai/pull/19274) Add \`/login claude-agent\` to Pax, signing in through Claude Code: 3 major findings backed by a quoted diff line: Sign-out can crash on a logout timeout, after the account is already removed
  - major in src/pydantic\_ai\_pax/pydantic\_ai\_pax/models/accounts.py:196: Sign-out can crash on a logout timeout, after the account is already removed `return claude_code.logout(item.profile)`
  - major in src/pydantic\_ai\_pax/pydantic\_ai\_pax/models/claude\_code.py:1: Blocking subprocess calls in sign\_out and logout without handling timeout/launch errors `return claude_code.logout(item.profile)`
  - major in src/pydantic\_ai\_pax/pydantic\_ai\_pax/models/resolver.py:150: Profile accounts of claude-agent not checked for credentials `row.provider == ref.provider and row.profile is None and row.plugin_login is not None`
  - …and 5 more findings, see judge.json
- [#19283](https://github.com/pydantic/pydantic-ai/pull/19283) Add Claude Opus 5.6 (\`claude-opus-5-6\`) and Claude Sonnet 5.6 (\`claude-sonnet-5-6\`) support: same-function conflict with \#19352 on tests/test\_capability\_spec.py::test\_model\_json\_schema\_with\_capabilities
- [#19286](https://github.com/pydantic/pydantic-ai/pull/19286) Leave \`execute\_tool\` and \`invoke\_agent\` spans \`UNSET\` when a durable engine suspends the run: not reviewed: no reviewer has a review saved for this PR
- [#19300](https://github.com/pydantic/pydantic-ai/pull/19300) Document how \`MCPToolset\` caches tool, resource and prompt lists: 1 major finding backed by a quoted diff line: Docs say cached lists are dropped on list\_changed, but also say pre-built clients never install the handler, while the docstring says pre-built clients should disable caching
  - major in docs/mcp/client.md:31: Docs say cached lists are dropped on list\_changed, but also say pre-built clients never install the handler, while the docstring says pre-built clients should d… `client the handler isn't installed, so caches are only invalidated when the session ends. On the`
  - minor in docs/mcp/client.md:69: Thread-safety claim added without any supporting test or code change ``Concurrent [`Agent.run_sync`][pydantic_ai.agent.AbstractAgent.run_sync] threads must each get their own toolset, client and transport.``
  - minor in docs/mcp/client.md:69: Doc asserts cross-loop RuntimeError on shared toolset with no diagnostic guidance ``Concurrent [`Agent.run_sync`][pydantic_ai.agent.AbstractAgent.run_sync] threads must each get their own toolset, client and transport. `run_…``
  - …and 1 more findings, see judge.json
- [#19306](https://github.com/pydantic/pydantic-ai/pull/19306) Document \`serialize\_by\_alias\` for tool results that keep their aliases in stored history: not reviewed: no reviewer has a review saved for this PR
- [#19311](https://github.com/pydantic/pydantic-ai/pull/19311) Run a tool behind \`DefinitionGate\` that history records as withdrawn: not reviewed: no reviewer has a review saved for this PR
- [#19319](https://github.com/pydantic/pydantic-ai/pull/19319) Say which \`claude\_agent\_\*\` settings a compaction summary request does not inherit: not reviewed: no reviewer has a review saved for this PR
- [#19320](https://github.com/pydantic/pydantic-ai/pull/19320) Withdraw a deferred capability's state keys when it's unloaded: 1 major finding backed by a quoted diff line: No test for withdrawing keys a capability enqueued
  - major in tests/test\_capability\_unload.py:3016: No test for withdrawing keys a capability enqueued `producers = _unloaded_capability_ids(ctx.deps.root_capability, run_context)`
  - minor in pydantic\_ai\_slim/pydantic\_ai/\_agent\_graph.py:2827: Untested: unload from before\_model\_request withdraws a request late `def _unloaded_capability_ids(root: AbstractCapability[Any], run_context: RunContext[DepsT]) -> set[str]:`
- [#19326](https://github.com/pydantic/pydantic-ai/pull/19326) Make the Comparison Drift agent file what it confirmed before its budget runs out: 2 major findings backed by a quoted diff line: Budget-notice instructions assume context holds the confirmed rows, which compaction can break
  - major in .github/workflows/shared/prompts/pydantic-ai-comparison-drift.md:78: Budget-notice instructions assume context holds the confirmed rows, which compaction can break `the issue from the confirmed rows already in your context (the last re-read`
  - major in .github/workflows/shared/prompts/pydantic-ai-comparison-drift.md:87: Findings file may be unwritable or unreadable under the sandbox, which breaks the whole recovery scheme `- Keep a running findings file at`
  - minor in .github/workflows/shared/prompts/pydantic-ai-comparison-drift.md:69: Per-page limit of about 20 tool calls has no total cap, and the budget might still run out `- Spend at most about 20 tool calls on any one page, then move on. Leave out a`
  - …and 3 more findings, see judge.json
- [#19329](https://github.com/pydantic/pydantic-ai/pull/19329) Offer only safe-output tools in the gh-aw shim's last tenth of requests: not reviewed: no reviewer has a review saved for this PR
- [#19330](https://github.com/pydantic/pydantic-ai/pull/19330) Refuse MCP sampling with a system prompt in a run that doesn't connect a lowered \`MCPToolset\`: same-function conflict with \#19300 on pydantic\_ai\_slim/pydantic\_ai/mcp.py::MCPToolset
- [#19340](https://github.com/pydantic/pydantic-ai/pull/19340) Keep a lowered system prompt's unset \`dynamic\_ref\` and \`forwarded\` out of \`PrefectDurability\` task cache keys: not reviewed: no reviewer has a review saved for this PR
- [#19342](https://github.com/pydantic/pydantic-ai/pull/19342) Map the errors a legacy \`httpx.AsyncClient\` raises on \`GoogleModel\`, \`OpenAIChatModel\` and \`OpenAIResponsesModel\`: not reviewed: no reviewer has a review saved for this PR
- [#19343](https://github.com/pydantic/pydantic-ai/pull/19343) docs: add vernot to Third-Party Capabilities: not reviewed: no reviewer has a review saved for this PR
- [#19346](https://github.com/pydantic/pydantic-ai/pull/19346) Bump docutils from 0.22.4 to 0.23.1: not reviewed: no reviewer has a review saved for this PR
- [#19347](https://github.com/pydantic/pydantic-ai/pull/19347) Render a \`StatePart\` with its \`key\` in \`render\_history\_as\_data\`, and leave replaced \`on\_change='rewrite'\` values out: same-function conflict with \#19357, \#19351 on src/pydantic\_ai\_harness/pydantic\_ai\_harness/compaction/\_relevance\_compaction.py::\_rebuild
- [#19351](https://github.com/pydantic/pydantic-ai/pull/19351) Show only the \`context\_id\` system prompt in effect in \`render\_history\_as\_data(include\_system=True)\`: same-function conflict with \#19357, \#19347 on src/pydantic\_ai\_harness/pydantic\_ai\_harness/compaction/\_relevance\_compaction.py::\_rebuild
- [#19352](https://github.com/pydantic/pydantic-ai/pull/19352) Type \`extra\_body\` settings as \`Mapping\[str, object\] \| None\`: same-function conflict with \#19283 on tests/test\_capability\_spec.py::test\_model\_json\_schema\_with\_capabilities
- [#19354](https://github.com/pydantic/pydantic-ai/pull/19354) Leave a superseded \`compaction\_survival\` part out of the first user message \`SlidingWindowCompaction\` keeps: not reviewed: no reviewer has a review saved for this PR
- [#19355](https://github.com/pydantic/pydantic-ai/pull/19355) Keep a system prompt's \`context\_id\` and \`dynamic\_ref\` through a UI adapter round trip: not reviewed: no reviewer has a review saved for this PR
- [#19357](https://github.com/pydantic/pydantic-ai/pull/19357) Restore an appended system prompt as its latest statement in \`SummarizingCompaction\` and \`RelevanceCompaction\`: same-function conflict with \#19351, \#19347 on src/pydantic\_ai\_harness/pydantic\_ai\_harness/compaction/\_relevance\_compaction.py::\_rebuild
- [#19360](https://github.com/pydantic/pydantic-ai/pull/19360) Keep a Pax conversation saveable when Esc cancels a turn during one of its saves: not reviewed: no reviewer has a review saved for this PR
- [#19365](https://github.com/pydantic/pydantic-ai/pull/19365) Bring the \`Permissions\` docs page in line with resolved-path matching, workspace-keyed approvals and network-share writes: not reviewed: no reviewer has a review saved for this PR
- [#19370](https://github.com/pydantic/pydantic-ai/pull/19370) Bound the Pax interrupt batching tests' editor with \`READINESS\_WAIT\_TIMEOUT\`: not reviewed: no reviewer has a review saved for this PR
- [#19371](https://github.com/pydantic/pydantic-ai/pull/19371) Keep text from an edited \`Freehand\` transcript or a provider error out of \`Freehand\`'s operator-voice notes: not reviewed: no reviewer has a review saved for this PR

## OK (10)

- [#19275](https://github.com/pydantic/pydantic-ai/pull/19275) Stop \`test\_job\_files\_removed\_while\_waiting\` racing the shell call's 0.5 s timeout: only minor findings (1), none blocking
- [#19280](https://github.com/pydantic/pydantic-ai/pull/19280) Reserve the tool calls a \`CodeMode\` script makes in \`WrapUpAtLimits\`: only minor findings (3), none blocking
- [#19291](https://github.com/pydantic/pydantic-ai/pull/19291) Report where the built-in \`\_io\` module is created again in Python 3.11 test runs: only minor findings (4), none blocking
- [#19313](https://github.com/pydantic/pydantic-ai/pull/19313) Recognise submodules from \`.gitmodules\` in \`RepoContext\` nested traversal: only minor findings (6), none blocking
- [#19318](https://github.com/pydantic/pydantic-ai/pull/19318) Keep an unloaded capability's tool withdrawn after a compaction: only minor findings (1), none blocking
- [#19321](https://github.com/pydantic/pydantic-ai/pull/19321) Update the Agno planning and Google ADK skills cells on the comparison pages: both reviewers found nothing
- [#19322](https://github.com/pydantic/pydantic-ai/pull/19322) Raise a \`UserError\` instead of dropping waiting \`deferred\_tool\_requests\` calls: only minor findings (3), none blocking
- [#19324](https://github.com/pydantic/pydantic-ai/pull/19324) Make a queued Pax command wait while a \`!\` line holds the terminal: only minor findings (2), none blocking
- [#19327](https://github.com/pydantic/pydantic-ai/pull/19327) Name the current run's prompt as the \`LLMReminder\` goal in a run started from \`message\_history\`: only minor findings (2), none blocking
- [#19335](https://github.com/pydantic/pydantic-ai/pull/19335) Withdraw the state of a capability a \`before\_model\_request\` hook unloads on that same request: only minor findings (3), none blocking

## Conflicts

- same-function src/pydantic\_ai\_harness/pydantic\_ai\_harness/compaction/\_relevance\_compaction.py::\_rebuild: review \#19357, \#19351, \#19347 in that order. \#19347, \#19351, \#19357 all change \_rebuild in src/pydantic\_ai\_harness/pydantic\_ai\_harness/compaction/\_relevance\_compaction.py; review \#19357 first (smallest, 63 changed lines vs 172), then \#19351, \#19347
- same-function src/pydantic\_ai\_harness/pydantic\_ai\_harness/compaction/\_summarizing\_compaction.py::\_summarized: review \#19357, \#19351, \#19347 in that order. \#19347, \#19351, \#19357 all change \_summarized in src/pydantic\_ai\_harness/pydantic\_ai\_harness/compaction/\_summarizing\_compaction.py; review \#19357 first (smallest, 63 changed lines vs 172), then \#19351, \#19347
- same-function pydantic\_ai\_slim/pydantic\_ai/\_history\_data.py::\_iter\_elements: review \#19351, \#19347 in that order. \#19347, \#19351 all change \_iter\_elements in pydantic\_ai\_slim/pydantic\_ai/\_history\_data.py; review \#19351 first (smallest, 172 changed lines vs 190), then \#19347
- same-function pydantic\_ai\_slim/pydantic\_ai/\_history\_data.py::render\_history\_as\_data: review \#19351, \#19347 in that order. \#19347, \#19351 all change render\_history\_as\_data in pydantic\_ai\_slim/pydantic\_ai/\_history\_data.py; review \#19351 first (smallest, 172 changed lines vs 190), then \#19347
- same-function pydantic\_ai\_slim/pydantic\_ai/mcp.py::MCPToolset: review \#19300, \#19330 in that order. \#19300, \#19330 all change MCPToolset in pydantic\_ai\_slim/pydantic\_ai/mcp.py; review \#19300 first (smallest, 26 changed lines vs 104), then \#19330
- same-function pydantic\_ai\_slim/pydantic\_ai/models/openai/\_responses\_model.py::\_instance\_profile\_defaults: review \#19271, \#19273 in that order. \#19271, \#19273 all change \_instance\_profile\_defaults in pydantic\_ai\_slim/pydantic\_ai/models/openai/\_responses\_model.py; review \#19271 first (smallest, 2233 changed lines vs 3932), then \#19273
- same-function pydantic\_ai\_slim/pydantic\_ai/models/openai/\_responses\_model.py::\_map\_response\_native\_tool\_call\_part: review \#19271, \#19273 in that order. \#19271, \#19273 all change \_map\_response\_native\_tool\_call\_part in pydantic\_ai\_slim/pydantic\_ai/models/openai/\_responses\_model.py; review \#19271 first (smallest, 2233 changed lines vs 3932), then \#19273
- same-function pydantic\_ai\_slim/pydantic\_ai/models/openai/\_responses\_model.py::except: review \#19271, \#19273 in that order. \#19271, \#19273 all change except in pydantic\_ai\_slim/pydantic\_ai/models/openai/\_responses\_model.py; review \#19271 first (smallest, 2233 changed lines vs 3932), then \#19273
- same-function pydantic\_ai\_slim/pydantic\_ai/profiles/openai.py::OpenAIModelProfile: review \#19271, \#19273 in that order. \#19271, \#19273 all change OpenAIModelProfile in pydantic\_ai\_slim/pydantic\_ai/profiles/openai.py; review \#19271 first (smallest, 2233 changed lines vs 3932), then \#19273
- same-function pydantic\_ai\_slim/pydantic\_ai/providers/openai.py::model\_profile: review \#19271, \#19273 in that order. \#19271, \#19273 all change model\_profile in pydantic\_ai\_slim/pydantic\_ai/providers/openai.py; review \#19271 first (smallest, 2233 changed lines vs 3932), then \#19273
- …and 23 more, see conflicts.json

## What went wrong

- The correctness reviewer did not review \#19262, \#19263, \#19271, \#19283, \#19286, \#19306, \#19311, \#19319, \#19329, \#19330, \#19340, \#19342, \#19343, \#19346, \#19347, \#19351, \#19352, \#19354, \#19355, \#19357, \#19360, \#19365, \#19370, \#19371 (no model configured, or the spend cap stopped it).
- The security-observability reviewer did not review \#19262, \#19263, \#19271, \#19283, \#19286, \#19306, \#19311, \#19319, \#19329, \#19330, \#19340, \#19342, \#19343, \#19346, \#19347, \#19351, \#19352, \#19354, \#19355, \#19357, \#19360, \#19365, \#19370, \#19371 (no model configured, or the spend cap stopped it).
- \[cycle-1\] step collect failed: studio: run workflow\_run\_d0e2ba3a-02d3-4c9d-bb56-ac66b58e271c of collector interrupted
- \[cycle-1\] checkpoint saved: superstep 1, failed
- \[cycle-1\] ended failed: {"error":"studio: run workflow\_run\_d0e2ba3a-02d3-4c9d-bb56-ac66b58e271c of collector interrupted"}
- \[cycle-1\] resuming from checkpoint workflow\_checkpoint\_e13da4ab-025b-4cdc-ae3a-50be611ea144 (superstep 1, failed); finished steps are not run again
- \[cycle-1\] step collect failed: studio: run workflow\_run\_0255e913-a0f3-4564-b1f0-2ab280d5aa60 of collector interrupted
- \[cycle-1\] checkpoint saved: superstep 2, failed
- \[cycle-1\] ended failed: {"error":"studio: run workflow\_run\_0255e913-a0f3-4564-b1f0-2ab280d5aa60 of collector interrupted"}
- \[cycle-1\] resuming from checkpoint workflow\_checkpoint\_0c7f0078-8c24-4974-96f4-a41e561755db (superstep 2, failed); finished steps are not run again
- \[cycle-1\] step collect failed: studio: run workflow\_run\_c57b15ed-fcf4-4874-9e12-8d0f3c50e2a2 of collector interrupted
- \[cycle-1\] checkpoint saved: superstep 3, failed
- \[cycle-1\] ended failed: {"error":"studio: run workflow\_run\_c57b15ed-fcf4-4874-9e12-8d0f3c50e2a2 of collector interrupted"}
- \[cycle-1\] resuming from checkpoint workflow\_checkpoint\_25948019-51e1-41f2-b6c2-da1a0b0d1dfd (superstep 3, failed); finished steps are not run again
- \[reviewer\] PR \#19211 correctness: review failed: gh pr diff failed: could not find pull request diff: Get "https://api.github.com/repos/pydantic/pydantic-ai/pulls/19211": dial tcp 20.207.73.85:443: i/o timeout; 0 of 120 model calls
- \[cycle-1\] step review failed: fetch failed
- \[cycle-1\] checkpoint saved: superstep 6, failed
- …and 54 more problem lines in the run log

## Not checked

- The Judge read only the reviewers' findings, the saved diffs and the conflicts. Dependency advisories, benchmark numbers and SonarQube issues were not read.
- A finding is backed when its quoted line is in the saved diff. No code was run and no test was run.
- The diff was cut at the size limit, so only its start was reviewed: \#19273, \#19274.

Evidence for every verdict is in judge.json next to the night's data.
