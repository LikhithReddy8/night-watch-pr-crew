import {
  AgentWorkflowRunner,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
} from "@future-agi/omega-core";
import type { NightWatchConfig } from "./config.ts";
import { parseChangedDependencies, type DependencyChange } from "./deps.ts";
import { parseChangedFunctions } from "./diff.ts";
import { createGh, type GhRunner } from "./gh.ts";
import { createRunLog, type LogFn } from "./log.ts";
import { SafeRoot } from "./safe-fs.ts";
import { parseNightDate, parsePrNumber } from "./validate.ts";

export interface PrFile {
  path: string;
  additions: number;
  deletions: number;
  /** Functions and classes this PR changes in the file, from the diff. */
  functions: string[];
}

export interface PrRecord {
  number: number;
  title: string;
  url: string;
  files: PrFile[];
  /** The head commit when collected. Night mode reviews a PR again only when this changes. Absent on PRs saved before this field existed. */
  headSha?: string;
  /** True when `gh pr view` hit its 100-file cap, so `files` may be missing some. */
  filesMayBeTruncated: boolean;
  /** Dependencies this PR adds, removes or bumps in pyproject.toml, package.json and requirements files. Absent on PRs saved before this field existed. */
  dependencyChanges?: DependencyChange[];
  /** Set when the diff could not be fetched (GitHub refuses very large diffs); `functions` are then empty. */
  changedFunctionsError?: string;
  collectedAt: string;
}

export interface OpenPr {
  number: number;
  title: string;
}

export interface CollectorResult {
  status: "succeeded";
  date: string;
  target: string;
  prs: PrRecord[];
  collectedFile: string;
  logFile: string;
}

const GH_FILE_CAP = 100;

export function writeJsonAtomic(state: SafeRoot, file: string, value: unknown): void {
  state.writeAtomic(file, JSON.stringify(value, null, 2));
}

export function readJson<T>(state: SafeRoot, file: string): T {
  return JSON.parse(state.read(file)) as T;
}

function countFunctions(record: PrRecord): number {
  return record.files.reduce((sum, item) => sum + item.functions.length, 0);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface RawListItem {
  number: number;
  title: string;
  isDraft?: boolean;
}

interface RawView {
  number: number;
  title: string;
  url: string;
  /** The commit the PR's branch points at. */
  headRefOid?: string;
  files?: { path: string; additions: number; deletions: number }[];
}

/** List open, non-draft PRs on the target, oldest number first. */
export async function listOpenPrs(gh: GhRunner, config: NightWatchConfig): Promise<OpenPr[]> {
  const out = await gh([
    "pr", "list",
    "--repo", config.target,
    "--state", "open",
    "--draft=false",
    "--limit", String(config.maxPrs),
    "--json", "number,title,isDraft",
  ]);
  const items = JSON.parse(out) as RawListItem[];
  return items
    .filter((item) => item.isDraft !== true)
    .map((item) => ({ number: parsePrNumber(item.number), title: String(item.title) }))
    .sort((a, b) => a.number - b.number);
}

/** Fetch one PR's files and, from its diff, the functions it changes. */
export async function fetchPr(gh: GhRunner, config: NightWatchConfig, number: number): Promise<PrRecord> {
  const view = JSON.parse(
    await gh(["pr", "view", String(number), "--repo", config.target, "--json", "number,title,url,files,headRefOid"]),
  ) as RawView;
  const functionsByFile = new Map<string, string[]>();
  let dependencyChanges: DependencyChange[] = [];
  let changedFunctionsError: string | undefined;
  try {
    const diff = await gh(["pr", "diff", String(number), "--repo", config.target]);
    for (const changed of parseChangedFunctions(diff)) functionsByFile.set(changed.file, changed.functions);
    dependencyChanges = parseChangedDependencies(diff);
  } catch (error) {
    changedFunctionsError = errorText(error);
  }
  const files = (view.files ?? []).map((file) => ({
    path: file.path,
    additions: file.additions,
    deletions: file.deletions,
    functions: functionsByFile.get(file.path) ?? [],
  }));
  return {
    number: view.number,
    title: view.title,
    url: view.url,
    files,
    ...(typeof view.headRefOid === "string" && /^[0-9A-Za-z_-]{1,64}$/.test(view.headRefOid) ? { headSha: view.headRefOid } : {}),
    filesMayBeTruncated: files.length >= GH_FILE_CAP,
    dependencyChanges,
    ...(changedFunctionsError === undefined ? {} : { changedFunctionsError }),
    collectedAt: new Date().toISOString(),
  };
}

/** Paths of one night's files, relative to the state folder. `date` is already validated. */
export interface Night {
  dir: string;
  prsDir: string;
  listFile: string;
  listCheckpoint: string;
  collectCheckpoint: string;
  collectedFile: string;
  detectCheckpoint: string;
  conflictsFile: string;
  diffsDir: string;
  reviewsDir: string;
  reviewCheckpoint: string;
  reviewSpendFile: string;
  reviewCallsFile: string;
  reviewPauseFile: string;
  claudeCwd: string;
}

export function nightPaths(date: string): Night {
  return {
    dir: date,
    prsDir: `${date}/prs`,
    listFile: `${date}/open-prs.json`,
    listCheckpoint: `${date}/list.checkpoint.json`,
    collectCheckpoint: `${date}/collect.checkpoint.json`,
    collectedFile: `${date}/collected.json`,
    detectCheckpoint: `${date}/detect.checkpoint.json`,
    conflictsFile: `${date}/conflicts.json`,
    diffsDir: `${date}/diffs`,
    reviewsDir: `${date}/reviews`,
    reviewCheckpoint: `${date}/review.checkpoint.json`,
    reviewSpendFile: `${date}/review-spend.json`,
    reviewCallsFile: `${date}/review-calls.json`,
    reviewPauseFile: `${date}/review.pause.json`,
    claudeCwd: `${date}/claude-cwd`,
  };
}

interface Context {
  config: NightWatchConfig;
  gh: GhRunner;
  log: LogFn;
  night: Night;
  state: SafeRoot;
}

function buildTools(ctx: Context) {
  const listPrs = tool({
    name: "list_open_prs",
    description: "List the open, non-draft pull requests on the target repository.",
    execute: async () => {
      ctx.log("collector", `listing open non-draft PRs on ${ctx.config.target}`);
      const prs = await listOpenPrs(ctx.gh, ctx.config);
      writeJsonAtomic(ctx.state, ctx.night.listFile, prs);
      ctx.log("collector", `found ${prs.length} open non-draft PRs: ${prs.map((pr) => `#${pr.number}`).join(" ") || "none"}`);
      return { count: prs.length, numbers: prs.map((pr) => pr.number) };
    },
  });

  const collectPr = tool({
    name: "collect_pr",
    description: "Fetch one PR's files and changed functions and save them to disk.",
    inputSchema: { number: "number" },
    execute: async (input: { number: number }) => {
      const number = parsePrNumber(input.number);
      const file = `${ctx.night.prsDir}/${number}.json`;
      // The saved file is the source of truth: a PR saved before a crash is never fetched again, even if the
      // checkpoint that would have recorded it was not written yet.
      if (ctx.state.exists(file)) {
        const saved = readJson<PrRecord>(ctx.state, file);
        ctx.log("collector", `PR #${number}: already saved, not fetching again`);
        return { number, files: saved.files.length, functions: countFunctions(saved), cached: true };
      }
      ctx.log("collector", `PR #${number}: fetching files and diff`);
      const record = await fetchPr(ctx.gh, ctx.config, number);
      writeJsonAtomic(ctx.state, file, record);
      const functions = countFunctions(record);
      const note = record.changedFunctionsError ? ` (diff unavailable: ${record.changedFunctionsError})` : "";
      ctx.log("collector", `PR #${number}: saved ${record.files.length} files, ${functions} changed functions${note}`);
      return { number, files: record.files.length, functions, cached: false };
    },
  });
  return { listPrs, collectPr };
}

/** Save each checkpoint to disk as the run takes it, and log every step event. Awaited by the runner before the next step. */
function eventHandler(stage: string, state: SafeRoot, checkpointFile: string, log: LogFn) {
  return (event: AgentWorkflowStreamEvent) => {
    switch (event.kind) {
      case "workflow.step.started":
        log(stage, `step ${event.nodeId} started`);
        break;
      case "workflow.step.finished":
        log(stage, `step ${event.nodeId} finished`);
        break;
      case "workflow.step.failed":
        log(stage, `step ${event.nodeId} failed: ${event.error ?? "unknown error"}`);
        break;
      case "workflow.checkpointed":
        if (event.checkpoint) {
          writeJsonAtomic(state, checkpointFile, event.checkpoint);
          log(stage, `checkpoint saved: superstep ${event.checkpoint.superstep}, ${event.checkpoint.phase}`);
        }
        break;
      default:
        break;
    }
  };
}

type ToolList = NonNullable<NonNullable<Parameters<typeof createOmega>[0]>["tools"]>;

export interface StageOptions {
  stage: string;
  workflow: AgentWorkflow;
  tools: ToolList;
  state: SafeRoot;
  checkpointFile: string;
  log: LogFn;
}

/** Run a workflow stage, or resume it from its saved checkpoint. Returns the last checkpoint on disk. */
export async function runStage(options: StageOptions): Promise<AgentWorkflowCheckpoint> {
  const { stage, workflow, state, checkpointFile, log } = options;
  const saved = state.exists(checkpointFile) ? readJson<AgentWorkflowCheckpoint>(state, checkpointFile) : undefined;
  if (saved?.phase === "finished") {
    log(stage, `already finished (checkpoint ${saved.id}), skipping`);
    return saved;
  }
  const app = createOmega({ tools: options.tools });
  const runner = new AgentWorkflowRunner({
    runtime: app.runtime,
    onEvent: eventHandler(stage, state, checkpointFile, log),
    // Pull requests run one per superstep; the default cap of 64 would stop a busy repo.
    maxSupersteps: workflow.nodes.length + 8,
    // Idempotence comes from the per-PR files, not from Omega's tool journal.
    journal: false,
  });
  const input = { input: { stage } };
  let run;
  if (saved) {
    log(stage, `resuming from checkpoint ${saved.id} (superstep ${saved.superstep}, ${saved.phase}); finished steps are not run again`);
    run = await runner.resume(workflow, input, { checkpoint: saved });
  } else {
    log(stage, "starting");
    run = await runner.run(workflow, input);
  }
  if (run.status !== "succeeded") {
    const detail = JSON.stringify(run.output);
    log(stage, `ended ${run.status}: ${detail}`);
    throw new Error(`Stage ${stage} ${run.status}: ${detail}`);
  }
  log(stage, `succeeded in ${run.supersteps} supersteps`);
  return readJson<AgentWorkflowCheckpoint>(state, checkpointFile);
}

export interface CollectorOptions {
  config: NightWatchConfig;
  /** YYYY-MM-DD. Names the night's state folder and log; runs with the same date resume each other. */
  date: string;
  /** Replace the GitHub CLI runner (tests). */
  gh?: GhRunner;
}

/**
 * The Collector: list open non-draft PRs, then collect each one's files and changed functions.
 *
 * Two Omega workflows, both checkpointed to disk after every step. Stage one lists the PRs. Stage two is built from
 * that list, one tool step per PR, so a restart resumes at the first PR that was not finished.
 */
export async function runCollector(options: CollectorOptions): Promise<CollectorResult> {
  const { config } = options;
  const date = parseNightDate(options.date);
  const night = nightPaths(date);
  const state = SafeRoot.open(config.stateDir);
  state.mkdir(night.prsDir);
  const { log, file: logFile } = createRunLog(config.runsDir, date);
  const gh = options.gh ?? createGh(config.ghBin);
  const ctx: Context = { config, gh, log, night, state };
  const { listPrs, collectPr } = buildTools(ctx);

  log("collector", `night ${date}: target ${config.target}`);

  const listWorkflow = defineWorkflow({
    name: "night-watch-list",
    steps: [inputStep(), toolStep("list", listPrs, { arguments: {} }), outputStep()],
  });
  await runStage({ stage: "list", workflow: listWorkflow.workflow, tools: [listPrs], state, checkpointFile: night.listCheckpoint, log });
  const prs = readJson<OpenPr[]>(state, night.listFile).map((pr) => ({ ...pr, number: parsePrNumber(pr.number) }));

  if (prs.length > 0) {
    const collectWorkflow = defineWorkflow({
      name: "night-watch-collect",
      steps: [
        inputStep(),
        ...prs.map((pr) => toolStep(`pr-${pr.number}`, collectPr, { arguments: { number: pr.number } })),
        outputStep(),
      ],
    });
    await runStage({ stage: "collect", workflow: collectWorkflow.workflow, tools: [collectPr], state, checkpointFile: night.collectCheckpoint, log });
  } else {
    log("collector", "no open non-draft PRs, nothing to collect");
  }

  const records = prs.map((pr) => readJson<PrRecord>(state, `${night.prsDir}/${pr.number}.json`));
  writeJsonAtomic(state, night.collectedFile, { date, target: config.target, prs: records });
  log("collector", `done: ${records.length} PRs written to ${night.collectedFile}`);
  return {
    status: "succeeded",
    date,
    target: config.target,
    prs: records,
    collectedFile: state.path(night.collectedFile),
    logFile,
  };
}
