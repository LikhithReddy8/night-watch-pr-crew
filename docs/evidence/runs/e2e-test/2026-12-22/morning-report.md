# Night Watch morning report: 2026-12-22

Target `pydantic/pydantic-ai`. 5 PRs: 0 blocking, 2 need a look, 3 ok. 12 findings backed by the diff, 0 dropped because their quote is not in it.

## Blocking (0)

None.

## Needs a look (2)

- [#19236](https://github.com/pydantic/pydantic-ai/pull/19236) Tell the toolset a lowered capability's \`DynamicToolset\` builds its authority, so it refuses MCP sampling outside a run: 1 major finding backed by a quoted diff line: Authority is not applied to toolsets built for a per-step factory in every path
  - major in pydantic\_ai\_slim/pydantic\_ai/toolsets/\_dynamic.py:62: Authority is not applied to toolsets built for a per-step factory in every path `if toolset is not None and (authority := self._lowest_owner_authority) is not None:`
  - minor in pydantic\_ai\_slim/pydantic\_ai/toolsets/\_dynamic.py:71: Authority is written permanently onto a toolset the factory may share `toolset.apply(lambda leaf: leaf._note_lowered_owner(authority)) # pyright: ignore[reportPrivateUsage]`
  - minor in tests/test\_mcp.py:3860: No test for the lowest-authority-wins merge or a factory that returns None `dynamic._note_lowered_owner('none') # pyright: ignore[reportPrivateUsage]`
- [#19238](https://github.com/pydantic/pydantic-ai/pull/19238) Build core system-voice text only from string literals or \`OperatorText\`: 2 major findings backed by a quoted diff line: MCP sampling system prompt is vouched as \`OperatorText\` unconditionally
  - major in pydantic\_ai\_slim/pydantic\_ai/\_mcp.py:34: MCP sampling system prompt is vouched as \`OperatorText\` unconditionally `request_parts.append(system_voice(messages.OperatorText(system_prompt)))`
  - major in tests/test\_system\_voice.py:58: Guard check lets \`OperatorText(\<arbitrary str\>)\` pass, so it doesn't enforce the stated invariant `return _called_name(content) == 'OperatorText'`
  - minor in pydantic\_ai\_slim/pydantic\_ai/\_system\_voice.py:30: \`system\_voice\` timestamp default and the call-site wrappers have no behavioral tests `return SystemPromptPart(content, timestamp=timestamp or now_utc(), scope=scope)`
  - …and 2 more findings, see judge.json

## OK (3)

- [#19234](https://github.com/pydantic/pydantic-ai/pull/19234) Wait for the cut-short Hatchet replay itself to finish, so it cannot take over the next test's run: only minor findings (2), none blocking
- [#19235](https://github.com/pydantic/pydantic-ai/pull/19235) Don't ask a sub-agent's question again on a run whose history already holds it: both reviewers found nothing
- [#19240](https://github.com/pydantic/pydantic-ai/pull/19240) Keep a per-step \`DynamicCapability\` factory attributed to its \`WrapperCapability\` on every step: only minor findings (2), none blocking

## Conflicts

None found.

## What went wrong

Nothing the log or the Judge recorded.

## Not checked

- The Judge read only the reviewers' findings, the saved diffs and the conflicts. Dependency advisories, benchmark numbers and SonarQube issues were not read.
- A finding is backed when its quoted line is in the saved diff. No code was run and no test was run.

Evidence for every verdict is in judge.json next to the night's data.
