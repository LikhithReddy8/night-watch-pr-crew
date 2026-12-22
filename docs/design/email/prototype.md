# Night Watch · `pydantic/pydantic-ai` · 2026-12-22

**00:00–05:02 UTC (6 × 60m cycles) — 0 blocking PRs; 5 have major findings (start here), 8 are conflict-only, and 17 went unreviewed after the model cap hit in cycle 3.**

**KPIs:** PRs watched **40** (0 blocking / 30 needs-look / 10 ok) · Major findings **8** across 5 PRs (52 kept, 0 dropped) · Conflicts **33** (4 clusters) · Coverage **16/40** (40% both reviewers) · Model budget **120/120** (capped cycle 3)

## 1. Start here (5 PRs with major findings)

| # | PR | Findings | Top finding | Location |
|---|---|---|---|---|
| 1 | [#19274](https://github.com/pydantic/pydantic-ai/pull/19274) | 3 major, 5 minor (diff cut) | Sign-out can crash on a logout timeout after account removal | `src/pydantic_ai_pax/pydantic_ai_pax/models/accounts.py:196` |
| 2 | [#19326](https://github.com/pydantic/pydantic-ai/pull/19326) | 2 major, 4 minor | Budget-notice assumes context holds confirmed rows (compaction breaks it) | `.github/workflows/shared/prompts/pydantic-ai-comparison-drift.md:78` |
| 3 | [#19268](https://github.com/pydantic/pydantic-ai/pull/19268) | 1 major, 2 minor | No test covers the new `unpublished` / exit 125 path in sh launcher | `src/pydantic_ai_harness/pydantic_ai_harness/shell/_jobs.py:299` |
| 4 | [#19300](https://github.com/pydantic/pydantic-ai/pull/19300) | 1 major, 3 minor (+conflict) | Docs say `list_changed` drops cache, yet pre-built clients lack handler | `docs/mcp/client.md:31` |
| 5 | [#19320](https://github.com/pydantic/pydantic-ai/pull/19320) | 1 major, 1 minor | No test for withdrawing keys a capability enqueued | `tests/test_capability_unload.py:3016` |

## 2. Conflict clusters (33 same-function conflicts; 23 more in `conflicts.json`)

| PR cluster (review order) | Shared functions | Review first & why |
|---|---|---|
| [#19357](https://github.com/pydantic/pydantic-ai/pull/19357) → [#19351](https://github.com/pydantic/pydantic-ai/pull/19351) → [#19347](https://github.com/pydantic/pydantic-ai/pull/19347) | `_rebuild` `_summarized` `_iter_elements` `render_history_as_data` | [#19357](https://github.com/pydantic/pydantic-ai/pull/19357) first (63 changed lines vs 172, 190); all 3 unreviewed |
| [#19271](https://github.com/pydantic/pydantic-ai/pull/19271) → [#19273](https://github.com/pydantic/pydantic-ai/pull/19273) | `_instance_profile_defaults` `_map_response_native_tool_call_part` `except` `OpenAIModelProfile` `model_profile` | [#19271](https://github.com/pydantic/pydantic-ai/pull/19271) first (2,233 changed lines vs 3,932; [#19273](https://github.com/pydantic/pydantic-ai/pull/19273) diff cut, 4 minor) |
| [#19300](https://github.com/pydantic/pydantic-ai/pull/19300) → [#19330](https://github.com/pydantic/pydantic-ai/pull/19330) | `MCPToolset` | [#19300](https://github.com/pydantic/pydantic-ai/pull/19300) first (26 changed lines vs 104; also has 1 major finding) |
| [#19283](https://github.com/pydantic/pydantic-ai/pull/19283) / [#19352](https://github.com/pydantic/pydantic-ai/pull/19352) | `test_model_json_schema_with_capabilities` | Both unreviewed (budget cap); inspect smaller diff first |

## 3. Coverage — 16/40 fully reviewed (40%)

`[█████░░░░░░░░░░░░░░░] 10 OK (25%) | [███] 6 Reviewed Needs-Look (15%) | [████████████] 24 Incomplete (60%)`
Model budget hit **120/120 during cycle 3**, leaving **24 PRs not fully reviewed** by both reviewers (17 saved no review; 7 conflict PRs skipped). **Suggested fix:** raise `maxModelCallsPerNight` to ~**240**.

## 4. All 40 PRs by status

**Needs a look — reviewed (6):**

| PR | Title | Status |
|---|---|---|
| [#19274](https://github.com/pydantic/pydantic-ai/pull/19274) | Add `/login claude-agent` to Pax | 3 major, 5 minor (diff cut) |
| [#19326](https://github.com/pydantic/pydantic-ai/pull/19326) | Comparison Drift agent findings before budget runs out | 2 major, 4 minor |
| [#19268](https://github.com/pydantic/pydantic-ai/pull/19268) | Atomic `Shell` job handle in sh & PowerShell launchers | 1 major, 2 minor |
| [#19300](https://github.com/pydantic/pydantic-ai/pull/19300) | Document `MCPToolset` list caching | 1 major, 3 minor + conflict |
| [#19320](https://github.com/pydantic/pydantic-ai/pull/19320) | Withdraw deferred capability's state keys on unload | 1 major, 1 minor |
| [#19273](https://github.com/pydantic/pydantic-ai/pull/19273) | Send back `openai_background` reasoning without summary | conflict + 4 minor (diff cut) |

**Not reviewed (17, budget exhausted):** [#19262](https://github.com/pydantic/pydantic-ai/pull/19262), [#19263](https://github.com/pydantic/pydantic-ai/pull/19263), [#19286](https://github.com/pydantic/pydantic-ai/pull/19286), [#19306](https://github.com/pydantic/pydantic-ai/pull/19306), [#19311](https://github.com/pydantic/pydantic-ai/pull/19311), [#19319](https://github.com/pydantic/pydantic-ai/pull/19319), [#19329](https://github.com/pydantic/pydantic-ai/pull/19329), [#19340](https://github.com/pydantic/pydantic-ai/pull/19340), [#19342](https://github.com/pydantic/pydantic-ai/pull/19342), [#19343](https://github.com/pydantic/pydantic-ai/pull/19343), [#19346](https://github.com/pydantic/pydantic-ai/pull/19346), [#19354](https://github.com/pydantic/pydantic-ai/pull/19354), [#19355](https://github.com/pydantic/pydantic-ai/pull/19355), [#19360](https://github.com/pydantic/pydantic-ai/pull/19360), [#19365](https://github.com/pydantic/pydantic-ai/pull/19365), [#19370](https://github.com/pydantic/pydantic-ai/pull/19370), [#19371](https://github.com/pydantic/pydantic-ai/pull/19371) (+ 7 conflict-only PRs in §2 = 24 incomplete).

**OK — non-blocking (10):**

| PR | Summary | Minor | PR | Summary | Minor |
|---|---|---|---|---|---|
| [#19321](https://github.com/pydantic/pydantic-ai/pull/19321) | Agno & ADK comparison cells | 0 | [#19280](https://github.com/pydantic/pydantic-ai/pull/19280) | Reserve `CodeMode` calls in `WrapUpAtLimits` | 3 |
| [#19275](https://github.com/pydantic/pydantic-ai/pull/19275) | Stop shell wait race on 0.5 s timeout | 1 | [#19322](https://github.com/pydantic/pydantic-ai/pull/19322) | Raise `UserError` on waiting deferred tools | 3 |
| [#19318](https://github.com/pydantic/pydantic-ai/pull/19318) | Keep unloaded tool withdrawn post-compaction | 1 | [#19335](https://github.com/pydantic/pydantic-ai/pull/19335) | Withdraw state unloaded in `before_model_request` | 3 |
| [#19324](https://github.com/pydantic/pydantic-ai/pull/19324) | Queue Pax command while `!` holds terminal | 2 | [#19291](https://github.com/pydantic/pydantic-ai/pull/19291) | Report `_io` re-creation in Python 3.11 tests | 4 |
| [#19327](https://github.com/pydantic/pydantic-ai/pull/19327) | Name prompt as `LLMReminder` goal | 2 | [#19313](https://github.com/pydantic/pydantic-ai/pull/19313) | Recognise `.gitmodules` in `RepoContext` | 6 |

## 5. Run health (3 supervisor restarts recovered · 35 Omega traces exported)

| Cycle | 1 (00:00) | 2 (01:00) | 3 (02:00 · cap hit) | 4 (03:00) | 5 (04:00) | 6 (05:00) |
|---|---|---|---|---|---|---|
| Bar (`#` new, `-` reused) | `##########` | `###-------` | `##-------` | `-----` | `----` | `----` |
| Counts (new / reused) | 80 / 0 | 26 / 54 | 15 / 58 | 0 / 42 | 0 / 34 | 0 / 32 |

Note: 3 cycle-1 collector interruptions recovered from checkpoint; 1 GitHub diff timeout on [#19211](https://github.com/pydantic/pydantic-ai/pull/19211).

## 6. What was not checked
Dependency advisories, benchmarks, and SonarQube issues were not read; no code or tests ran (52 findings kept by diff-quote match, 0 dropped). Diffs truncated at size limit: [#19273](https://github.com/pydantic/pydantic-ai/pull/19273), [#19274](https://github.com/pydantic/pydantic-ai/pull/19274). Evidence in `judge.json` & `conflicts.json`.
