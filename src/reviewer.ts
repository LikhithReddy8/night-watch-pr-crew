import { defineWorkflow, inputStep, outputStep, tool, toolStep, type ModelProvider, type OmegaSpend } from "@future-agi/omega-core";
import { nightPaths, readJson, runStage, writeJsonAtomic, type PrRecord } from "./collector.ts";
import type { NightWatchConfig } from "./config.ts";
import { createGh, type GhRunner } from "./gh.ts";
import { createRunLog, sanitizeLogText, type LogFn } from "./log.ts";
import { SpendCapError, createModelClient, providerFromConfig, type ModelClient } from "./model.ts";
import {
  REVIEWER_ROLES,
  parseFindings,
  reviewPrompt,
  reviewerInstructions,
  type Finding,
  type ReviewerRole,
} from "./review.ts";
import { SafeRoot } from "./safe-fs.ts";
import { parseNightDate, parsePrNumber } from "./validate.ts";

/** What one reviewer said about one PR, saved to `reviews/<number>.<reviewer>.json`. */
export interface ReviewRecord {
  pr: number;
  reviewer: ReviewerRole;
  /** `error`: the diff or the model failed, or the model's answer was unusable. The PR counts as not reviewed by this reviewer. */
  status: "ok" | "error";
  error?: string;
  /** True when the diff was cut at `maxDiffChars`; the reviewer saw only its start. */
  diffTruncated: boolean;
  findings: Finding[];
  /** Items of the model's answer that were not well-formed findings. */
  rejectedFindings: number;
  reviewedAt: string;
}

export interface ReviewerResult {
  status: "succeeded" | "skipped";
  date: string;
  /** Every review record on disk for the night's PRs, in PR order. */
  reviews: ReviewRecord[];
  spentUsd: number;
  maxSpendUsd: number;
}

export interface ReviewerOptions {
  config: NightWatchConfig;
  date: string;
  /** Replace the GitHub CLI runner (tests). */
  gh?: GhRunner;
  /** Replace the model provider (tests). Without it, `config.reviewModel` names one. */
  provider?: ModelProvider;
}

interface CollectedFile {
  prs: PrRecord[];
}

export function reviewFile(date: string, pr: number, role: ReviewerRole): string {
  return `${nightPaths(date).reviewsDir}/${pr}.${role}.json`;
}

export function diffFile(date: string, pr: number): string {
  return `${nightPaths(date).diffsDir}/${pr}.diff`;
}

function errorText(error: unknown): string {
  return sanitizeLogText(error instanceof Error ? error.message : String(error));
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Spend saved by an earlier run of the same night. A missing or damaged file counts as nothing spent. */
function loadSpend(state: SafeRoot, file: string): OmegaSpend | undefined {
  if (!state.exists(file)) return undefined;
  const saved = readJson<Partial<Record<keyof OmegaSpend, unknown>>>(state, file);
  const { inputTokens, outputTokens, totalTokens, usd } = saved;
  if (!isCount(inputTokens) || !isCount(outputTokens) || !isCount(totalTokens) || !isCount(usd)) return undefined;
  return { inputTokens, outputTokens, totalTokens, usd };
}

interface ReviewContext {
  config: NightWatchConfig;
  date: string;
  state: SafeRoot;
  log: LogFn;
  gh: GhRunner;
  model: ModelClient;
  prs: Map<number, PrRecord>;
  spendFile: string;
}

/** The diff the reviewers see, saved so the Judge can check quotes against exactly this text. */
async function loadDiff(ctx: ReviewContext, pr: number): Promise<{ diff: string; truncated: boolean }> {
  const file = diffFile(ctx.date, pr);
  if (ctx.state.exists(file)) {
    const diff = ctx.state.read(file);
    return { diff, truncated: diff.length >= ctx.config.maxDiffChars };
  }
  const full = await ctx.gh(["pr", "diff", String(pr), "--repo", ctx.config.target]);
  const truncated = full.length > ctx.config.maxDiffChars;
  const diff = truncated ? full.slice(0, ctx.config.maxDiffChars) : full;
  ctx.state.mkdir(nightPaths(ctx.date).diffsDir);
  ctx.state.writeAtomic(file, diff);
  return { diff, truncated };
}

function saveSpend(ctx: ReviewContext): number {
  const spend = ctx.model.spent();
  writeJsonAtomic(ctx.state, ctx.spendFile, spend);
  return spend.usd;
}

async function reviewOne(ctx: ReviewContext, pr: number, role: ReviewerRole): Promise<Record<string, string | number | boolean>> {
  const file = reviewFile(ctx.date, pr, role);
  // The saved review is the source of truth: a review saved before a kill is not paid for again.
  if (ctx.state.exists(file)) {
    const saved = readJson<ReviewRecord>(ctx.state, file);
    ctx.log("reviewer", `PR #${pr} ${role}: already reviewed, not calling the model again`);
    return { pr, role, findings: saved.findings.length, cached: true };
  }
  const record = ctx.prs.get(pr);
  if (record === undefined) throw new Error(`PR #${pr} is not in collected.json.`);

  let outcome: Pick<ReviewRecord, "status" | "findings" | "rejectedFindings" | "diffTruncated"> & { error?: string };
  try {
    const { diff, truncated } = await loadDiff(ctx, pr);
    try {
      const answer = await ctx.model.ask({
        name: `Reviewer ${role}`,
        instructions: reviewerInstructions(role),
        prompt: reviewPrompt({
          number: pr,
          title: record.title,
          files: record.files.map((item) => item.path),
          diff,
          diffTruncated: truncated,
        }),
      });
      const parsed = parseFindings(answer, role, pr);
      outcome = { status: "ok", findings: parsed.findings, rejectedFindings: parsed.rejected, diffTruncated: truncated };
    } finally {
      saveSpend(ctx);
    }
  } catch (error) {
    if (error instanceof SpendCapError) {
      // Nothing is saved: the PR stays unreviewed, and the Judge says so. Raise the cap and clear the stage to retry.
      ctx.log("reviewer", `PR #${pr} ${role}: not reviewed, the spend cap of $${ctx.model.maxUsd.toFixed(2)} would be crossed (${errorText(error)})`);
      return { pr, role, skipped: "spend-cap" };
    }
    const message = errorText(error);
    outcome = { status: "error", error: message, findings: [], rejectedFindings: 0, diffTruncated: false };
  }

  const saved: ReviewRecord = { pr, reviewer: role, ...outcome, reviewedAt: new Date().toISOString() };
  ctx.state.mkdir(nightPaths(ctx.date).reviewsDir);
  writeJsonAtomic(ctx.state, file, saved);
  const spent = ctx.model.spent().usd;
  if (saved.status === "ok") {
    const rejected = saved.rejectedFindings > 0 ? ` (${saved.rejectedFindings} unusable items dropped)` : "";
    const cut = saved.diffTruncated ? ", diff cut at the size limit" : "";
    ctx.log("reviewer", `PR #${pr} ${role}: ${saved.findings.length} findings${rejected}${cut}; spent $${spent.toFixed(4)} of $${ctx.model.maxUsd.toFixed(2)}`);
  } else {
    ctx.log("reviewer", `PR #${pr} ${role}: review failed: ${saved.error ?? "unknown error"}; spent $${spent.toFixed(4)} of $${ctx.model.maxUsd.toFixed(2)}`);
  }
  return { pr, role, findings: saved.findings.length, status: saved.status };
}

export function readReviews(state: SafeRoot, date: string, prs: readonly number[]): ReviewRecord[] {
  const found: ReviewRecord[] = [];
  for (const pr of prs) {
    for (const role of REVIEWER_ROLES) {
      const file = reviewFile(date, pr, role);
      if (state.exists(file)) found.push(readJson<ReviewRecord>(state, file));
    }
  }
  return found;
}

/**
 * The reviewers: for every collected PR, the Correctness reviewer and then the Security + Observability reviewer each
 * make one model call through Omega. One workflow, one tool step per (PR, reviewer), checkpointed after each step.
 * All calls share one spend ledger capped at `config.maxSpendUsd` for the night; the spend is saved after every call, so a
 * restart continues from what was already spent. Without a model (`reviewModel` unset) the stage is skipped.
 */
export async function runReviewers(options: ReviewerOptions): Promise<ReviewerResult> {
  const { config } = options;
  const date = parseNightDate(options.date);
  const night = nightPaths(date);
  const state = SafeRoot.open(config.stateDir);
  const { log } = createRunLog(config.runsDir, date);
  if (!state.exists(night.collectedFile)) throw new Error(`No collected PRs for ${date}: run the Collector first.`);
  const collected = readJson<CollectedFile>(state, night.collectedFile);
  const prNumbers = collected.prs.map((pr) => parsePrNumber(pr.number));

  const provider = options.provider ?? providerFromConfig(config);
  if (provider === undefined) {
    log("reviewer", "skipped: no reviewModel in the config, so no model call is made");
    return { status: "skipped", date, reviews: [], spentUsd: 0, maxSpendUsd: config.maxSpendUsd };
  }

  const initialSpend = loadSpend(state, night.reviewSpendFile);
  const model = createModelClient({
    provider,
    maxUsd: config.maxSpendUsd,
    ...(config.modelPrice ? { price: config.modelPrice } : {}),
    ...(initialSpend ? { initialSpend } : {}),
  });
  const ctx: ReviewContext = {
    config,
    date,
    state,
    log,
    gh: options.gh ?? createGh(config.ghBin),
    model,
    prs: new Map(collected.prs.map((pr) => [pr.number, pr])),
    spendFile: night.reviewSpendFile,
  };
  if (initialSpend) log("reviewer", `spend so far tonight: $${initialSpend.usd.toFixed(4)} of $${config.maxSpendUsd.toFixed(2)}`);

  const reviewTool = tool({
    name: "review_pr",
    description: "Ask one reviewer to review one PR's diff and save its findings.",
    inputSchema: { number: "number", reviewer: "string" },
    execute: async (input: { number: number; reviewer: string }) => {
      const role = REVIEWER_ROLES.find((candidate) => candidate === input.reviewer);
      if (role === undefined) throw new Error("Unknown reviewer.");
      return reviewOne(ctx, parsePrNumber(input.number), role);
    },
  });

  log("reviewer", `reviewing ${prNumbers.length} PRs with ${provider.id}, spend cap $${config.maxSpendUsd.toFixed(2)}`);
  if (prNumbers.length > 0) {
    const workflow = defineWorkflow({
      name: "night-watch-review",
      steps: [
        inputStep(),
        ...prNumbers.flatMap((pr) =>
          REVIEWER_ROLES.map((role) =>
            toolStep(`${role === "correctness" ? "rc" : "rs"}-${pr}`, reviewTool, { arguments: { number: pr, reviewer: role } }),
          ),
        ),
        outputStep(),
      ],
    });
    await runStage({ stage: "review", workflow: workflow.workflow, tools: [reviewTool], state, checkpointFile: night.reviewCheckpoint, log });
  }

  const spent = loadSpend(state, night.reviewSpendFile)?.usd ?? 0;
  log("reviewer", `done: spent $${spent.toFixed(4)} of $${config.maxSpendUsd.toFixed(2)}`);
  return { status: "succeeded", date, reviews: readReviews(state, date, prNumbers), spentUsd: spent, maxSpendUsd: config.maxSpendUsd };
}
