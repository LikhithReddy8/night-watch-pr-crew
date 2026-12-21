#!/usr/bin/env node
// A stand-in for the user's `claude` binary, so tests never call the real one and need no sign-in.
// It behaves like `claude -p --output-format json`: the task arrives on standard input, one JSON result goes to stdout.
// The answer is the same canned findings the fake API model gives (see fake-model.ts).
//   FAKE_CLAUDE_LOG          appended with one JSON line per call: `{ pr, role, args, cwd, hasApiKey, task }`
//   FAKE_CLAUDE_LIMIT_FILE   a counter file; the first FAKE_CLAUDE_LIMIT_COUNT calls (default 1) answer with a usage limit
//   FAKE_CLAUDE_LIMIT_COUNT  how many calls hit the limit before one succeeds
//   FAKE_CLAUDE_LIMIT_ALWAYS set to `1`: every call answers with the usage limit
//   FAKE_CLAUDE_STALL        a marker file; the call named by FAKE_CLAUDE_STALL_CALL (`<pr> <role>`) writes it and hangs
//   FAKE_CLAUDE_STALL_NTH    with FAKE_CLAUDE_STALL_COUNT (a counter file): stall only the nth call with that name
//   FAKE_CLAUDE_TOOL         set to `1`: the call answers as if it had tried a tool (a permission denial)
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { fakeFindings } from "./fake-model.ts";

let task = "";
for await (const chunk of process.stdin) task += chunk;

const pr = Number(/Pull request #(\d+)/.exec(task)?.[1] ?? 0);
const role = task.includes("Security and Observability reviewer") ? "security-observability" : "correctness";
const args = process.argv.slice(2);

if (process.env.FAKE_CLAUDE_LOG) {
  const line = { pr, role, args, cwd: process.cwd(), hasApiKey: "ANTHROPIC_API_KEY" in process.env, task };
  appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify(line)}\n`);
}

function print(result) {
  process.stdout.write(`${JSON.stringify({ type: "result", session_id: "fake-session", num_turns: 1, total_cost_usd: 0, ...result })}\n`);
}

const limitFile = process.env.FAKE_CLAUDE_LIMIT_FILE;
if (process.env.FAKE_CLAUDE_LIMIT_ALWAYS === "1") {
  print({ subtype: "success", is_error: true, result: "Claude AI usage limit reached|1700000000" });
  process.exit(1);
}
if (limitFile) {
  const seen = existsSync(limitFile) ? Number(readFileSync(limitFile, "utf8")) : 0;
  const hits = Number(process.env.FAKE_CLAUDE_LIMIT_COUNT ?? 1);
  if (seen < hits) {
    writeFileSync(limitFile, String(seen + 1));
    print({ subtype: "success", is_error: true, result: "You've hit your usage limit. Your limit resets soon." });
    process.exit(1);
  }
}

if (process.env.FAKE_CLAUDE_STALL && process.env.FAKE_CLAUDE_STALL_CALL === `${pr} ${role}`) {
  // FAKE_CLAUDE_STALL_NTH (default 1): stall only the nth call with that name, counted in FAKE_CLAUDE_STALL_COUNT.
  const countFile = process.env.FAKE_CLAUDE_STALL_COUNT;
  const seen = countFile && existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0;
  if (countFile) writeFileSync(countFile, String(seen + 1));
  if (seen + 1 === Number(process.env.FAKE_CLAUDE_STALL_NTH ?? 1)) {
    writeFileSync(process.env.FAKE_CLAUDE_STALL, "stalled");
    await new Promise((done) => setTimeout(done, 120_000));
  }
}

if (process.env.FAKE_CLAUDE_TOOL === "1") {
  print({
    subtype: "success",
    is_error: false,
    result: "I tried to edit a file.",
    permission_denials: [{ tool_name: "Write", tool_use_id: "t1", tool_input: { file_path: "notes.txt", content: "secret" } }],
  });
  process.exit(0);
}

// Claude often wraps its JSON in prose and a code fence; the reviewers must cope.
print({ subtype: "success", is_error: false, result: `Here is my review:\n\`\`\`json\n${JSON.stringify({ findings: fakeFindings(pr, role) })}\n\`\`\`` });
