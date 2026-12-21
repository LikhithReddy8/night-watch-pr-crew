import { defineWorkflow, inputStep, outputStep, tool, toolStep, type ModelProvider, type OmegaSpend } from "@future-agi/omega-core";
import { nightPaths, readJson, type Night, runStage, writeJsonAtomic, type PrRecord } from "./collector.ts";
import type { NightWatchConfig } from "./config.ts";
import { createGh, type GhRunner } from "./gh.ts";
import { createRunLog, sanitizeLogText, type LogFn } from "./log.ts";
import { findClaudeCodeBinary } from "@future-agi/omega-code-worker-adapter";
import { createClaudeClient, type PauseInfo, type PauseStore } from "./claude.ts";
import { createModelClient, providerFromConfig, type ModelClient } from "./model.ts";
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
  /** Which route the model calls took; absent when the stage was skipped. */
  provider?: ModelClient["kind"];
  /** Dollars spent through the API route; 0 on the Claude Code route, where a plan has no per-call price. */
  spentUsd: number;
  maxSpendUsd: number;
  /** Model calls made tonight (on either route), counting earlier runs of the same night. */
  modelCalls: number;
  /** The one-line usage summary for the terminal, for example `spent $0.0100 of $2.00` or `3 of 120 model calls`. */
  usageLine: string;
}

export interface ReviewerOptions {
  config: NightWatchConfig;
  date: string;
  /** Replace the GitHub CLI runner (tests). */
  gh?: GhRunner;
  /**
   * The folder that keeps the night-wide usage: calls or spend, and any saved plan-limit pause. Night mode runs the
   * reviewers once per cycle in a folder of their own; this keeps the cap for the whole night. Default: the stage's own folder.
   */
  nightState?: SafeRoot;
  /** Replace the API model provider (tests). It forces the `api` route. Without it, `config.reviewProvider` decides. */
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

/** Calls made by an earlier run of the same night on the Claude Code route. A missing or damaged file counts as none. */
function loadCalls(state: SafeRoot, file: string): number {
  if (!state.exists(file)) return 0;
  const { calls } = readJson<{ calls?: unknown }>(state, file);
  return isCount(calls) ? Math.floor(calls) : 0;
}

function pauseStore(state: SafeRoot, file: string): PauseStore {
  return {
    load() {
      if (!state.exists(file)) return undefined;
      const saved = readJson<Partial<Record<keyof PauseInfo, unknown>>>(state, file);
      const { attempt, waitedMs, resumeAt, step } = saved;
      if (!isCount(attempt) || !isCount(waitedMs) || typeof resumeAt !== "string" || Number.isNaN(Date.parse(resumeAt))) return undefined;
      return { attempt, waitedMs, resumeAt, step: typeof step === "string" ? step : "" };
    },
    save: (info) => writeJsonAtomic(state, file, info),
    clear() {
      if (state.exists(file)) state.remove(file);
    },
  };
}

interface ReviewContext {
  config: NightWatchConfig;
  date: string;
  state: SafeRoot;
  log: LogFn;
  gh: GhRunner;
  model: ModelClient;
  prs: Map<number, PrRecord>;
  usageState: SafeRoot;
  usageFile: string;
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

function saveUsage(ctx: ReviewContext): void {
  writeJsonAtomic(ctx.usageState, ctx.usageFile, ctx.model.usage());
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
        step: `PR #${pr} ${role}`,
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
      saveUsage(ctx);
    }
  } catch (error) {
    if (ctx.model.isCapError(error)) {
      // Nothing is saved: the PR stays unreviewed, and the Judge says so. Raise the cap and clear the stage to retry.
      ctx.log("reviewer", `PR #${pr} ${role}: not reviewed, ${sanitizeLogText(ctx.model.capMessage(error))}`);
      return { pr, role, skipped: "cap" };
    }
    const message = errorText(error);
    outcome = { status: "error", error: message, findings: [], rejectedFindings: 0, diffTruncated: false };
  }

  const saved: ReviewRecord = { pr, reviewer: role, ...outcome, reviewedAt: new Date().toISOString() };
  ctx.state.mkdir(nightPaths(ctx.date).reviewsDir);
  writeJsonAtomic(ctx.state, file, saved);
  const usage = ctx.model.usageLine();
  if (saved.status === "ok") {
    const rejected = saved.rejectedFindings > 0 ? ` (${saved.rejectedFindings} unusable items dropped)` : "";
    const cut = saved.diffTruncated ? ", diff cut at the size limit" : "";
    ctx.log("reviewer", `PR #${pr} ${role}: ${saved.findings.length} findings${rejected}${cut}; ${usage}`);
  } else {
    ctx.log("reviewer", `PR #${pr} ${role}: review failed: ${saved.error ?? "unknown error"}; ${usage}`);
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

interface ChosenModel {
  model: ModelClient;
  /** Where the usage file and the pause live. */
  usageState: SafeRoot;
  /** The file the client's usage is saved to after every call. */
  usageFile: string;
  /** True when an earlier run of the same night already used the model. */
  priorUsage: boolean;
}

/**
 * Pick the route to a model. A `provider` passed in (tests) or `reviewProvider: "api"` is the API route with its dollar
 * cap; the default is the user's own Claude Code with a call cap. Returns the reason as text when no model can be used,
 * which skips the stage.
 */
function chooseModel(options: ReviewerOptions, state: SafeRoot, night: Night, log: LogFn): ChosenModel | string {
  const { config } = options;
  const usageState = options.nightState ?? state;
  if (options.provider !== undefined || config.reviewProvider === "api") {
    const provider = options.provider ?? providerFromConfig(config);
    if (provider === undefined) return "no reviewModel in the config, so no model call is made";
    const initialSpend = loadSpend(usageState, night.reviewSpendFile);
    const initialCalls = loadCalls(usageState, night.reviewSpendFile);
    const model = createModelClient({
      provider,
      initialCalls,
      maxUsd: config.maxSpendUsd,
      ...(config.modelPrice ? { price: config.modelPrice } : {}),
      ...(initialSpend ? { initialSpend } : {}),
    });
    return { model, usageState, usageFile: night.reviewSpendFile, priorUsage: initialSpend !== undefined };
  }

  const binary = findClaudeCodeBinary(config.claudeBin === undefined ? {} : { explicitPath: config.claudeBin });
  if (!binary.ok) return "Claude Code (`claude`) was not found, so no model call is made";
  state.mkdir(night.claudeCwd);
  const initialCalls = loadCalls(usageState, night.reviewCallsFile);
  const model = createClaudeClient({
    binary: binary.path,
    cwd: state.path(night.claudeCwd),
    ...(config.claudeModel === undefined ? {} : { model: config.claudeModel }),
    maxCalls: config.maxModelCallsPerNight,
    initialCalls,
    backoffMs: config.planLimitBackoffMs,
    maxWaitMs: config.planLimitMaxWaitMs,
    pause: pauseStore(usageState, night.reviewPauseFile),
    onPause: (info) => {
      const seconds = (info.waitMs / 1000).toFixed(info.waitMs < 10_000 ? 1 : 0);
      log(
        "reviewer",
        info.resumed
          ? `paused: plan limit (saved before a restart), ${info.step}; waiting ${seconds}s more, then resuming this step`
          : `paused: plan limit at ${info.step}; checkpoint saved, waiting ${seconds}s (limit ${info.attempt} in a row, ${Math.round(info.waitedMs / 1000)}s paused so far), then resuming this step`,
      );
    },
  });
  return { model, usageState, usageFile: night.reviewCallsFile, priorUsage: initialCalls > 0 };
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

  const chosen = chooseModel(options, state, night, log);
  if (typeof chosen === "string") {
    log("reviewer", `skipped: ${chosen}`);
    return { status: "skipped", date, reviews: [], spentUsd: 0, maxSpendUsd: config.maxSpendUsd, modelCalls: 0, usageLine: "" };
  }
  const { model, usageState, usageFile, priorUsage } = chosen;
  const ctx: ReviewContext = {
    config,
    date,
    state,
    log,
    gh: options.gh ?? createGh(config.ghBin),
    model,
    prs: new Map(collected.prs.map((pr) => [pr.number, pr])),
    usageState,
    usageFile,
  };
  if (priorUsage) log("reviewer", model.priorLine());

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

  const limit =
    model.kind === "api" ? `spend cap $${config.maxSpendUsd.toFixed(2)}` : `at most ${config.maxModelCallsPerNight} model calls`;
  log("reviewer", `reviewing ${prNumbers.length} PRs with ${model.provider}, ${limit}`);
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

  const usageLine = model.usageLine();
  log("reviewer", `done: ${usageLine}`);
  return {
    status: "succeeded",
    date,
    reviews: readReviews(state, date, prNumbers),
    provider: model.kind,
    spentUsd: model.spentUsd(),
    maxSpendUsd: config.maxSpendUsd,
    modelCalls: model.usage().calls ?? 0,
    usageLine,
  };
}
