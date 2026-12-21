import { defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";
import { nightPaths, readJson, runStage, writeJsonAtomic } from "./collector.ts";
import type { NightWatchConfig } from "./config.ts";
import type { ConflictsFile } from "./detector.ts";
import { GMAIL, loadEmailCredentials, redactCredentials, sendMail, type EmailCredentials, type SmtpServer } from "./email.ts";
import { createGh, type GhRunner } from "./gh.ts";
import { judgePaths, type JudgeFile } from "./judge.ts";
import { createRunLog, type LogFn } from "./log.ts";
import { buildReport, logProblems, renderHtml, renderMarkdown, safeUrl } from "./report.ts";
import { SafeRoot } from "./safe-fs.ts";
import { parseNightDate } from "./validate.ts";

/** The morning report, relative to the runs folder (`runs/<date>/...`). */
export function reportPaths(date: string) {
  return { dir: date, markdown: `${date}/morning-report.md`, html: `${date}/morning-report.html` };
}

/** The Reporter's checkpoints and issue record, relative to the state folder. */
export function reporterStatePaths(date: string) {
  return {
    checkpoint: `${date}/report.checkpoint.json`,
    issueCheckpoint: `${date}/report-issue.checkpoint.json`,
    issueFile: `${date}/report-issue.json`,
    emailCheckpoint: `${date}/report-email.checkpoint.json`,
    emailFile: `${date}/report-email.json`,
  };
}

/** What is saved when the report was posted as an issue. */
export interface IssueRecord {
  repo: string;
  title: string;
  url: string;
}

export interface ReporterOptions {
  config: NightWatchConfig;
  date: string;
  /** Replace the GitHub CLI runner (tests). Only used to open the issue. */
  gh?: GhRunner;
  /** The folder that keeps the night-wide model spend, when the stage runs in a folder of its own (night mode). Default: the stage's own folder. */
  nightState?: SafeRoot;
  /** `owner/repo` of OUR OWN repository to post the report to as one GitHub Issue. Without it no issue is opened. */
  issueRepo?: string;
  /** Replace the mail server (tests). The default is smtp.gmail.com on port 465. Only used when `config.emailEnvFile` is set. */
  smtp?: SmtpServer;
}

/** `off`: no `emailEnvFile`. `sent`: the mail went out (now or in an earlier run). `failed`: it did not; the night goes on and a rerun tries again. */
export type EmailOutcome = "off" | "sent" | "failed";

export function emailSubject(date: string, target: string): string {
  return `Night Watch morning report ${date} - ${target}`;
}

export interface ReportResult {
  status: "succeeded";
  date: string;
  markdownFile: string;
  htmlFile: string;
  email: EmailOutcome;
  /** Set when an issue was requested. */
  issue?: IssueRecord;
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// GitHub refuses an issue body over 65536 characters.
const MAX_ISSUE_BODY = 60_000;

/** The issue goes to our own repository, never to the one being watched. */
export function parseIssueRepo(value: unknown, target: string): string {
  if (typeof value !== "string" || !REPO_PATTERN.test(value)) throw new Error('The issue repository must look like "owner/repo".');
  if (value.toLowerCase() === target.toLowerCase()) {
    throw new Error("The issue repository is the repository being watched. Post the report to our own repository instead.");
  }
  return value;
}

export function issueTitle(date: string, target: string): string {
  return `Night Watch morning report ${date} for ${target}`;
}

function spentUsd(state: SafeRoot, file: string): number | undefined {
  if (!state.exists(file)) return undefined;
  const usd = (readJson<{ usd?: unknown }>(state, file)).usd;
  return typeof usd === "number" && Number.isFinite(usd) && usd >= 0 ? usd : undefined;
}

interface IssueContext {
  gh: GhRunner;
  log: LogFn;
  state: SafeRoot;
  runs: SafeRoot;
  date: string;
  target: string;
  repo: string;
}

/** Open the issue once. The saved record is the truth; before creating, an issue with the same title is looked for, in case a kill came after the create. */
async function openIssue(ctx: IssueContext): Promise<IssueRecord> {
  const file = reporterStatePaths(ctx.date).issueFile;
  if (ctx.state.exists(file)) {
    const saved = readJson<IssueRecord>(ctx.state, file);
    ctx.log("reporter", `issue already opened on ${saved.repo}, not opening another`);
    return saved;
  }
  const title = issueTitle(ctx.date, ctx.target);
  const found = JSON.parse(
    await ctx.gh(["issue", "list", "--repo", ctx.repo, "--state", "all", "--search", `"${title}" in:title`, "--json", "number,title,url", "--limit", "30"]),
  ) as { title?: unknown; url?: unknown }[];
  const same = found.find((item) => item.title === title && safeUrl(item.url) !== undefined);
  let url: string;
  if (same !== undefined) {
    url = String(same.url);
    ctx.log("reporter", `an issue titled for this night already exists on ${ctx.repo}, not opening another`);
  } else {
    let body = ctx.runs.read(reportPaths(ctx.date).markdown);
    if (body.length > MAX_ISSUE_BODY) body = `${body.slice(0, MAX_ISSUE_BODY)}\n\n(cut at the issue size limit; the full report is runs/${ctx.date}/morning-report.md)\n`;
    url = (await ctx.gh(["issue", "create", "--repo", ctx.repo, "--title", title, "--body", body])).trim();
    if (safeUrl(url) === undefined) throw new Error("gh issue create did not print an issue URL.");
    ctx.log("reporter", `opened an issue on ${ctx.repo}: ${url}`);
  }
  const record: IssueRecord = { repo: ctx.repo, title, url };
  writeJsonAtomic(ctx.state, file, record);
  return record;
}

interface EmailContext {
  log: LogFn;
  state: SafeRoot;
  runs: SafeRoot;
  date: string;
  target: string;
  envFile: string;
  server: SmtpServer;
}

/**
 * Email the report as its own stage with its own checkpoint. The credentials are read from the env file only inside the
 * send step, kept in memory, and every error is redacted against them before it is thrown or logged. `report-email.json`
 * holds no address and no secret, only that the mail went out, so a resume never sends it twice. A failed send is logged and
 * returned as `failed`: it never fails the night, and the next run tries it again.
 */
async function emailReport(ctx: EmailContext): Promise<EmailOutcome> {
  const statePaths = reporterStatePaths(ctx.date);
  const sendTool = tool({
    name: "send_email",
    description: "Email the morning report: the HTML page and the Markdown text, unless it was already sent for this night.",
    execute: async (): Promise<Record<string, string | number | boolean>> => {
      if (ctx.state.exists(statePaths.emailFile)) {
        ctx.log("reporter", "email already sent, not sending another");
        return { sent: true, cached: true };
      }
      let credentials: EmailCredentials | undefined;
      try {
        credentials = loadEmailCredentials(ctx.envFile);
        const paths = reportPaths(ctx.date);
        await sendMail(ctx.server, credentials, {
          fromName: "Night Watch",
          subject: emailSubject(ctx.date, ctx.target),
          text: ctx.runs.read(paths.markdown),
          html: ctx.runs.read(paths.html),
        });
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        throw new Error(credentials === undefined ? text : redactCredentials(text, credentials));
      }
      const recipients = credentials.to.length;
      writeJsonAtomic(ctx.state, statePaths.emailFile, { sentAt: new Date().toISOString(), recipients });
      ctx.log("reporter", `emailed the morning report to ${recipients} recipient${recipients === 1 ? "" : "s"}`);
      return { sent: true, recipients, cached: false };
    },
  });
  const workflow = defineWorkflow({
    name: "night-watch-report-email",
    steps: [inputStep(), toolStep("email", sendTool, { arguments: {} }), outputStep()],
  });
  try {
    await runStage({ stage: "report-email", workflow: workflow.workflow, tools: [sendTool], state: ctx.state, checkpointFile: statePaths.emailCheckpoint, log: ctx.log });
  } catch (error) {
    ctx.log("reporter", `email not sent, the night goes on and a rerun will try again: ${error instanceof Error ? error.message : String(error)}`);
    return "failed";
  }
  return ctx.state.exists(statePaths.emailFile) ? "sent" : "failed";
}

/**
 * The Reporter: the last stage. It reads the Judge's `judge.json`, the conflicts and the night's run log, and writes
 * `runs/<date>/morning-report.md` and `morning-report.html` (one page with its style inline and no script). It makes no model call.
 *
 * The report is one Omega workflow with its own checkpoint. Opening a GitHub Issue is off by default: with `issueRepo`
 * set it is a second workflow with its own checkpoint, run after the files are written, so turning it on later still works,
 * and a restart never opens a second issue.
 */
export async function runReporter(options: ReporterOptions): Promise<ReportResult> {
  const { config } = options;
  const date = parseNightDate(options.date);
  const issueRepo = options.issueRepo === undefined ? undefined : parseIssueRepo(options.issueRepo, config.target);
  const night = nightPaths(date);
  const judgeFile = judgePaths(date).file;
  const paths = reportPaths(date);
  const statePaths = reporterStatePaths(date);
  const state = SafeRoot.open(config.stateDir);
  const runs = SafeRoot.open(config.runsDir);
  const { log } = createRunLog(config.runsDir, date);
  if (!state.exists(judgeFile)) throw new Error(`No verdicts for ${date}: run the Judge first.`);

  const writeTool = tool({
    name: "write_report",
    description: "Write the morning report as Markdown and as one self-contained HTML page.",
    execute: async () => {
      const judge = readJson<JudgeFile>(state, judgeFile);
      const logName = `night-${date}.log`;
      const spent = spentUsd(options.nightState ?? state, night.reviewSpendFile);
      const report = buildReport({
        date,
        target: judge.target,
        judge,
        ...(state.exists(night.conflictsFile) ? { conflicts: readJson<ConflictsFile>(state, night.conflictsFile) } : {}),
        logProblems: logProblems(runs.exists(logName) ? runs.read(logName) : ""),
        ...(spent === undefined ? {} : { spentUsd: spent, maxSpendUsd: config.maxSpendUsd }),
      });
      runs.mkdir(paths.dir);
      runs.writeAtomic(paths.markdown, renderMarkdown(report));
      runs.writeAtomic(paths.html, renderHtml(report));
      log("reporter", `wrote ${paths.markdown} and ${paths.html}: ${judge.counts.blocking} blocking, ${judge.counts["needs-look"]} needs-look, ${judge.counts.ok} ok`);
      return { prs: judge.prCount, problems: report.problems.length };
    },
  });
  const reportWorkflow = defineWorkflow({
    name: "night-watch-report",
    steps: [inputStep(), toolStep("report", writeTool, { arguments: {} }), outputStep()],
  });
  await runStage({ stage: "report", workflow: reportWorkflow.workflow, tools: [writeTool], state, checkpointFile: statePaths.checkpoint, log });

  let email: EmailOutcome = "off";
  if (config.emailEnvFile === undefined) {
    log("reporter", "no email: emailEnvFile is not set");
  } else {
    email = await emailReport({
      log,
      state,
      runs,
      date,
      target: readJson<JudgeFile>(state, judgeFile).target,
      envFile: config.emailEnvFile,
      server: options.smtp ?? GMAIL,
    });
  }

  let issue: IssueRecord | undefined;
  if (issueRepo === undefined) {
    log("reporter", "no GitHub issue: not requested");
  } else {
    const ctx: IssueContext = {
      gh: options.gh ?? createGh(config.ghBin),
      log,
      state,
      runs,
      date,
      target: readJson<JudgeFile>(state, judgeFile).target,
      repo: issueRepo,
    };
    const issueTool = tool({
      name: "open_issue",
      description: "Post the morning report as one GitHub Issue on our own repository, unless one is already open for this night.",
      execute: async () => {
        const record = await openIssue(ctx);
        return { repo: record.repo, url: record.url };
      },
    });
    const issueWorkflow = defineWorkflow({
      name: "night-watch-report-issue",
      steps: [inputStep(), toolStep("issue", issueTool, { arguments: {} }), outputStep()],
    });
    await runStage({ stage: "report-issue", workflow: issueWorkflow.workflow, tools: [issueTool], state, checkpointFile: statePaths.issueCheckpoint, log });
    issue = readJson<IssueRecord>(state, statePaths.issueFile);
  }

  return {
    status: "succeeded",
    date,
    markdownFile: runs.path(paths.markdown),
    htmlFile: runs.path(paths.html),
    email,
    ...(issue === undefined ? {} : { issue }),
  };
}
