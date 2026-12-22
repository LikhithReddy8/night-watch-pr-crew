import type { JsonObject } from "@future-agi/omega-core";
import { defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import { nightPaths, readJson, runStage, writeJsonAtomic, runCollector, type PrRecord } from "./collector.ts";
import type { NightWatchConfig } from "./config.ts";
import { runDetector } from "./detector.ts";
import { runJudge, judgePaths, type JudgeFile } from "./judge.ts";
import { createRunLog, sanitizeLogText, type LogFn } from "./log.ts";
import type { NightOptions } from "./night.ts";
import { parseIssueRepo, reportPaths, runReporter, type EmailOutcome } from "./reporter.ts";
import { REVIEWER_ROLES } from "./review.ts";
import { diffFile, readReviews, reviewFile, runReviewers, type ReviewRecord } from "./reviewer.ts";
import { SafeRoot } from "./safe-fs.ts";
import { clearStudioCycle, writeStudioCycle, type StudioClient } from "./studio-client.ts";
import { parseNightDate, parsePrNumber } from "./validate.ts";

/** What one cycle did, saved to `cycles/<n>/summary.json` and shown in the heartbeat line. */
export interface CycleSummary {
  cycle: number;
  cycles: number;
  prsSeen: number;
  /** Reviews made in this cycle (a model call each, or a failed attempt). */
  newReviews: number;
  /** Reviews copied from an earlier cycle because the PR's head commit did not change. */
  reusedReviews: number;
  /** Model calls made so far tonight, over all cycles. */
  modelCalls: number;
  /** The night's limit on model calls (Claude plan route), or its spend cap (API route). */
  limit: string;
  verdicts: { blocking: number; "needs-look": number; ok: number };
  finishedAt: string;
}

export interface NightModeOptions extends NightOptions {
  /** How long the night lasts, in hours. Default: `config.nightHours`. */
  hours?: number;
  /** Minutes between the starts of two cycles. Default: `config.cycleMinutes`. */
  everyMinutes?: number;
  /** Exact number of cycles and wait between them in milliseconds (tests); they replace the two above. */
  cycles?: number;
  everyMs?: number;
  /** Called after each cycle has finished, with its heartbeat summary. */
  onCycle?: (summary: CycleSummary) => void;
  /** A connected Studio: each stage then runs as a Studio run. `null`: Studio was tried and is not reachable. Absent: in-process, silently. */
  studio?: StudioClient | null;
}

export interface NightModeResult {
  date: string;
  cycles: number;
  summaries: CycleSummary[];
  markdownFile: string;
  htmlFile: string;
  /** What happened to the email after the final cycle. */
  email: EmailOutcome;
  issueUrl?: string;
}

const DURATION = /^(\d+(?:\.\d+)?)(s|m|h)?$/;

/** `60m`, `90s`, `1.5h` or a bare number of minutes, as minutes. */
export function parseEveryMinutes(text: string): number {
  const match = DURATION.exec(text.trim());
  if (match === null) throw new Error('"--every" must look like 60m, 90s or 1.5h.');
  const amount = Number(match[1]);
  const minutes = match[2] === "s" ? amount / 60 : match[2] === "h" ? amount * 60 : amount;
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 1440) throw new Error('"--every" must be more than zero and at most 24 hours.');
  return minutes;
}

/** `6` or `0.5`: hours, more than zero and at most 24. */
export function parseHours(text: string): number {
  const match = DURATION.exec(text.trim());
  const hours = match === null || match[2] !== undefined ? Number.NaN : Number(match[1]);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24) throw new Error('"--hours" must be a number of hours, more than zero and at most 24.');
  return hours;
}

/** How many cycles a night has: one start every `everyMs`, the first at the start of the night. */
export function cycleCount(hours: number, everyMs: number): number {
  return Math.max(1, Math.ceil((hours * 3_600_000) / everyMs));
}

/** Where a cycle's files live, relative to the state folder. Each cycle has a folder of its own, laid out like a one-shot night. */
export function cycleDir(date: string, cycle: number): string {
  return `${date}/cycles/${cycle}`;
}

function nightFile(date: string): string {
  return `${date}/night.json`;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

interface CarriedFile {
  reviews: string[];
}

function carriedFile(date: string, cycle: number): string {
  return `${cycleDir(date, cycle)}/carried.json`;
}

interface CollectedFile {
  prs: PrRecord[];
}

function copyIfMissing(root: SafeRoot, from: string, to: string): void {
  if (!root.exists(to)) root.writeAtomic(to, root.read(from));
}

/**
 * Reviews to reuse: a PR whose head commit is the same as in the cycle before keeps that cycle's finished reviews (and the
 * diff they saw), so only new or changed PRs cost a model call. A review that failed is not reused; it is tried again.
 * The list is a function of the two finished collections, so a resume computes the same one. Returns the reused file stems.
 */
function carryOver(root: SafeRoot, date: string, cycle: number): string[] {
  if (cycle < 2) return [];
  const here = cycleDir(date, cycle);
  const before = cycleDir(date, cycle - 1);
  const collected = nightPaths(date).collectedFile;
  const previous = new Map(readJson<CollectedFile>(root, `${before}/${collected}`).prs.map((pr) => [pr.number, pr]));
  const carried: string[] = [];
  const copies: [string, string][] = [];
  for (const pr of readJson<CollectedFile>(root, `${here}/${collected}`).prs) {
    const earlier = previous.get(pr.number);
    if (earlier?.headSha === undefined || earlier.headSha !== pr.headSha) continue;
    let reused = false;
    for (const role of REVIEWER_ROLES) {
      const file = reviewFile(date, pr.number, role);
      if (!root.exists(`${before}/${file}`)) continue;
      if (readJson<ReviewRecord>(root, `${before}/${file}`).status !== "ok") continue;
      copies.push([`${before}/${file}`, `${here}/${file}`]);
      carried.push(`${pr.number}.${role}`);
      reused = true;
    }
    const diff = diffFile(date, pr.number);
    if (reused && root.exists(`${before}/${diff}`)) copies.push([`${before}/${diff}`, `${here}/${diff}`]);
  }
  root.mkdir(`${here}/${date}/reviews`);
  root.mkdir(`${here}/${date}/diffs`);
  writeJsonAtomic(root, carriedFile(date, cycle), { reviews: carried } satisfies CarriedFile);
  for (const [from, to] of copies) copyIfMissing(root, from, to);
  return carried;
}

/** The night-wide model usage, saved by the reviewers after every call. */
function readUsage(root: SafeRoot, date: string): number {
  const night = nightPaths(date);
  for (const file of [night.reviewCallsFile, night.reviewSpendFile]) {
    if (!root.exists(file)) continue;
    const calls = readJson<{ calls?: unknown }>(root, file).calls;
    if (typeof calls === "number" && Number.isFinite(calls) && calls >= 0) return calls;
  }
  return 0;
}

function summarize(root: SafeRoot, config: NightWatchConfig, options: NightModeOptions, date: string, cycle: number, cycles: number): CycleSummary {
  const dir = cycleDir(date, cycle);
  const cycleState = SafeRoot.open(root.path(dir));
  const collected = readJson<CollectedFile>(cycleState, nightPaths(date).collectedFile);
  const numbers = collected.prs.map((pr) => parsePrNumber(pr.number));
  const reviews = readReviews(cycleState, date, numbers).length;
  const reused = root.exists(carriedFile(date, cycle)) ? readJson<CarriedFile>(root, carriedFile(date, cycle)).reviews.length : 0;
  const judged = readJson<JudgeFile>(cycleState, judgePaths(date).file);
  const api = config.reviewProvider === "api" || options.provider !== undefined;
  return {
    cycle,
    cycles,
    prsSeen: numbers.length,
    newReviews: Math.max(0, reviews - reused),
    reusedReviews: reused,
    modelCalls: readUsage(root, date),
    limit: api ? `spend cap $${config.maxSpendUsd.toFixed(2)}` : `${config.maxModelCallsPerNight} per night`,
    verdicts: { blocking: judged.counts.blocking, "needs-look": judged.counts["needs-look"], ok: judged.counts.ok },
    finishedAt: new Date().toISOString(),
  };
}

/** The heartbeat line of a cycle, as written to `runs/<date>/run.log` (after its timestamp). */
export function heartbeatText(summary: CycleSummary): string {
  const v = summary.verdicts;
  return (
    `cycle ${summary.cycle}/${summary.cycles} done: ${summary.prsSeen} PRs seen, ${summary.newReviews} new reviews ` +
    `(${summary.reusedReviews} reused), ${summary.modelCalls} model calls used (limit ${summary.limit}), ` +
    `verdicts ${v.blocking} blocking / ${v["needs-look"]} needs-look / ${v.ok} ok`
  );
}

function writeHeartbeat(runs: SafeRoot, date: string, summary: CycleSummary): void {
  const name = `${date}/run.log`;
  const marker = `[heartbeat] cycle ${summary.cycle}/${summary.cycles} done:`;
  // At-least-once, deduplicated: a restart after the line was written but before the cycle was marked finished adds nothing.
  if (runs.exists(name) && runs.read(name).includes(marker)) return;
  runs.mkdir(date);
  runs.append(name, `${summary.finishedAt} [heartbeat] ${sanitizeLogText(heartbeatText(summary))}\n`);
}

interface ReportResultFile {
  email: EmailOutcome;
  issueUrl?: string;
}

interface CycleContext {
  options: NightModeOptions;
  config: NightWatchConfig;
  date: string;
  cycle: number;
  cycles: number;
  root: SafeRoot;
  runs: SafeRoot;
  log: LogFn;
}

/** Runs a stage as a Studio run when Studio is connected, otherwise in-process. */
async function viaStudio(ctx: CycleContext, entry: string, inProcess: () => Promise<JsonObject>): Promise<JsonObject> {
  const studio = ctx.options.studio;
  if (!studio) return inProcess();
  ctx.log("night", `cycle ${ctx.cycle}/${ctx.cycles}: studio run ${entry}`);
  return studio.runEntry(entry);
}

/**
 * One cycle: the Collector, the Conflict Detector, the reviewers, the Judge and the Reporter, then the heartbeat, as one
 * Omega workflow with its own checkpoint. Each stage inside it keeps its own checkpoint too, in the cycle's folder, so a
 * kill at any point resumes in the same cycle, at the same step, in the middle of that stage.
 */
async function runCycle(ctx: CycleContext): Promise<CycleSummary> {
  const { options, date, cycle, cycles, root } = ctx;
  const dir = cycleDir(date, cycle);
  const final = cycle === cycles;
  // The email and the issue go out once, after the last cycle; earlier cycles only refresh the report files.
  const config: NightWatchConfig = { ...ctx.config, stateDir: root.path(dir) };
  if (!final) delete config.emailEnvFile;
  const gh = options.gh ? { gh: options.gh } : {};
  root.mkdir(dir);
  if (options.studio) writeStudioCycle(ctx.config.stateDir, date, { stateDir: root.path(dir), final, ...(options.issueRepo ? { issueRepo: options.issueRepo } : {}) });

  const collect = tool({
    name: "cycle_collect",
    description: "Collector for this cycle.",
    execute: async () => viaStudio(ctx, "collector", async () => ({ prs: (await runCollector({ config, date, ...gh })).prs.length })),
  });
  const detect = tool({
    name: "cycle_detect",
    description: "Conflict Detector for this cycle.",
    execute: async () =>
      viaStudio(ctx, "conflict-detector", async () => ({ conflicts: (await runDetector({ config, date, ...(options.detect ? { detect: options.detect } : {}) })).conflicts.length })),
  });
  const review = tool({
    name: "cycle_review",
    description: "Reviewers for this cycle: only new or changed PRs are sent to the model.",
    execute: async () => {
      const reused = carryOver(root, date, cycle);
      if (reused.length > 0) ctx.log("night", `cycle ${cycle}/${cycles}: reusing ${reused.length} earlier reviews of PRs whose head commit did not change`);
      const result = await viaStudio(ctx, "reviewers", async () => {
        const done = await runReviewers({ config, date, nightState: root, ...gh, ...(options.provider ? { provider: options.provider } : {}) });
        return { reviews: done.reviews.length };
      });
      return { ...result, reused: reused.length };
    },
  });
  const judge = tool({
    name: "cycle_judge",
    description: "Judge for this cycle.",
    execute: async () => {
      return viaStudio(ctx, "judge", async () => {
        const result = await runJudge({ config, date, ...(options.beforeJudge ? { beforePr: options.beforeJudge } : {}) });
        return { prs: result.verdicts.length, ...result.counts };
      });
    },
  });
  const report = tool({
    name: "cycle_report",
    description: "Reporter for this cycle: overwrites the morning report; mails it only after the last cycle.",
    execute: async () => {
      const result = await viaStudio(ctx, "reporter", async () => {
        const done = await runReporter({
          config,
          date,
          nightState: root,
          ...gh,
          ...(final && options.issueRepo ? { issueRepo: options.issueRepo } : {}),
          ...(options.smtp ? { smtp: options.smtp } : {}),
        });
        return { email: done.email, ...(done.issue ? { issueUrl: done.issue.url } : {}) };
      });
      const saved: ReportResultFile = { email: result.email as EmailOutcome, ...(typeof result.issueUrl === "string" ? { issueUrl: result.issueUrl } : {}) };
      writeJsonAtomic(root, `${dir}/report-result.json`, saved);
      return { email: saved.email };
    },
  });
  const heartbeat = tool({
    name: "cycle_heartbeat",
    description: "Write the cycle's heartbeat line to run.log.",
    execute: async () => {
      const summary = summarize(root, ctx.config, options, date, cycle, cycles);
      writeJsonAtomic(root, `${dir}/summary.json`, summary);
      writeHeartbeat(ctx.runs, date, summary);
      return { cycle, prsSeen: summary.prsSeen, newReviews: summary.newReviews };
    },
  });

  const workflow = defineWorkflow({
    name: "night-watch-cycle",
    steps: [
      inputStep(),
      toolStep("collect", collect, { arguments: {} }),
      toolStep("detect", detect, { arguments: {} }),
      toolStep("review", review, { arguments: {} }),
      toolStep("judge", judge, { arguments: {} }),
      toolStep("report", report, { arguments: {} }),
      toolStep("heartbeat", heartbeat, { arguments: {} }),
      outputStep(),
    ],
  });
  await runStage({
    stage: `cycle-${cycle}`,
    workflow: workflow.workflow,
    tools: [collect, detect, review, judge, report, heartbeat],
    state: root,
    checkpointFile: `${dir}/cycle.checkpoint.json`,
    log: ctx.log,
  });
  return readJson<CycleSummary>(root, `${dir}/summary.json`);
}

/**
 * Night mode: the whole crew, again and again, for `hours` hours, one cycle every `every` minutes (the first at the start).
 * Each cycle is its own Omega run. A cycle after the first reviews only PRs that are new or whose head commit changed and
 * reuses the earlier findings for the rest. The call cap and spend cap cover the whole night, not one cycle.
 *
 * The night's start time is saved, so after a kill the schedule carries on where it was: a finished cycle is skipped, the
 * cycle that was running resumes at the step that was running, and a cycle whose time has already passed starts at once.
 */
export async function runNightMode(options: NightModeOptions): Promise<NightModeResult> {
  const { config } = options;
  const date = parseNightDate(options.date);
  // Refuse a bad issue repository before any cycle runs.
  if (options.issueRepo !== undefined) parseIssueRepo(options.issueRepo, config.target);
  const everyMs = options.everyMs ?? (options.everyMinutes ?? config.cycleMinutes) * 60_000;
  const cycles = options.cycles ?? cycleCount(options.hours ?? config.nightHours, everyMs);
  const root = SafeRoot.open(config.stateDir);
  const runs = SafeRoot.open(config.runsDir);
  const { log } = createRunLog(config.runsDir, date);
  root.mkdir(`${date}/cycles`);

  let startedAt: number;
  if (root.exists(nightFile(date))) {
    startedAt = Date.parse(readJson<{ startedAt: string }>(root, nightFile(date)).startedAt);
    if (Number.isNaN(startedAt)) startedAt = Date.now();
    log("night", `resuming night ${date}: ${cycles} cycles, one every ${Math.round(everyMs / 1000)}s`);
  } else {
    startedAt = Date.now();
    writeJsonAtomic(root, nightFile(date), { startedAt: new Date(startedAt).toISOString(), cycles, everyMs });
    log("night", `night ${date}: ${cycles} cycles, one every ${Math.round(everyMs / 1000)}s`);
  }

  if (options.studio === null) log("night", "studio: not reachable, running in-process");
  else if (options.studio) log("night", "studio: reachable, each stage runs as a Studio run");

  const summaries: CycleSummary[] = [];
  // On a failure the cycle file stays, so a restart can reattach to a run still going in Studio.
  for (let cycle = 1; cycle <= cycles; cycle += 1) {
    const done = root.exists(`${cycleDir(date, cycle)}/summary.json`);
    if (!done) {
      const wait = startedAt + (cycle - 1) * everyMs - Date.now();
      if (wait > 0) {
        log("night", `cycle ${cycle}/${cycles}: waiting ${Math.ceil(wait / 1000)}s for its start`);
        await defaultSleep(wait);
      }
      log("night", `cycle ${cycle}/${cycles} starting`);
    }
    const summary = await runCycle({ options, config, date, cycle, cycles, root, runs, log });
    summaries.push(summary);
    if (!done) options.onCycle?.(summary);
  }
  if (options.studio) clearStudioCycle(config.stateDir, date);

  const paths = reportPaths(date);
  const last = readJson<ReportResultFile>(root, `${cycleDir(date, cycles)}/report-result.json`);
  return {
    date,
    cycles,
    summaries,
    markdownFile: runs.path(paths.markdown),
    htmlFile: runs.path(paths.html),
    email: last.email,
    ...(last.issueUrl === undefined ? {} : { issueUrl: last.issueUrl }),
  };
}
