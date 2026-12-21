// A stand-in for a paid model so tests need no network or API key. It is a real Omega ModelProvider, so the spend
// ledger, the agent runtime and the checkpointed workflow run exactly as they do with a live model.
//   FAKE_MODEL_LOG        appended with one line `<pr> <reviewer>` per model call
//   FAKE_MODEL_STALL      a marker file: the call named by FAKE_MODEL_STALL_CALL writes it and then hangs
//   FAKE_MODEL_STALL_CALL e.g. `2 correctness`
import { appendFileSync, writeFileSync } from "node:fs";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";

export const FAKE_MODEL_ID = "fake-reviewer";
/** USD per million tokens the tests give the spend ledger for the fake model. */
export const FAKE_PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 15 };

type Role = "correctness" | "security-observability";

function textOf(content: ModelRequest["messages"][number]["content"]): string {
  return typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
}

interface FakeFinding {
  kind: string;
  file: string;
  line?: number;
  severity: string;
  title: string;
  detail: string;
  evidence: string;
  fix?: string;
  mechanicalFix?: boolean;
}

/** What the fake reviewers say, per PR. The fake `gh` diff for PR n adds `result = self.run(prompt)  # pr n`. */
export function fakeFindings(pr: number, role: Role): FakeFinding[] {
  if (pr === 1 && role === "correctness") {
    return [
      {
        kind: "bug",
        file: "pkg/agent.py",
        line: 11,
        severity: "major",
        title: "Result is computed but the retry count is never checked",
        detail: "run_sync stores the result and returns it without any retry bookkeeping.",
        evidence: "result = self.run(prompt)  # pr 1",
        fix: "Wrap the call in the retry helper.",
      },
    ];
  }
  if (pr === 1 && role === "security-observability") {
    return [
      {
        kind: "security",
        file: "pkg/agent.py",
        severity: "blocker",
        title: "Shell injection through the prompt",
        detail: "The prompt reaches os.system.",
        evidence: "os.system(prompt)  # this line is not in the diff",
      },
    ];
  }
  if (pr === 2 && role === "security-observability") {
    return [
      {
        kind: "observability",
        file: "pkg/agent.py",
        line: 12,
        severity: "blocker",
        title: "Failure path returns silently",
        detail: "The new return has no log.",
        evidence: "return result",
        mechanicalFix: true,
      },
    ];
  }
  return [];
}

export function createFakeModel(): ModelProvider {
  const callLog = process.env.FAKE_MODEL_LOG;
  const stallMarker = process.env.FAKE_MODEL_STALL;
  const stallCall = process.env.FAKE_MODEL_STALL_CALL;
  const estimate = (request: ModelRequest) => JSON.stringify(request.messages).length;
  return {
    id: FAKE_MODEL_ID,
    supports: ["text"],
    honorsMaxOutputTokens: true,
    billing: "paid",
    hardBudget: { estimateInputTokens: estimate },
    async generate(request): Promise<ModelResponse> {
      const all = request.messages.map((message) => textOf(message.content)).join("\n");
      const pr = Number(/Pull request #(\d+)/.exec(all)?.[1] ?? 0);
      const role: Role = all.includes("Security and Observability reviewer") ? "security-observability" : "correctness";
      if (callLog) appendFileSync(callLog, `${pr} ${role}\n`);
      if (stallMarker && stallCall === `${pr} ${role}`) {
        writeFileSync(stallMarker, "stalled");
        await new Promise((done) => setTimeout(done, 120_000));
      }
      const content = JSON.stringify({ findings: fakeFindings(pr, role) });
      const inputTokens = Math.ceil(estimate(request) / 4);
      const outputTokens = Math.ceil(content.length / 4);
      return { content, toolCalls: [], usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } };
    },
  };
}
