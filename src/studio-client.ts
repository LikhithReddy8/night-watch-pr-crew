import type { JsonObject } from "@future-agi/omega-core";
// Night mode talks to Omega Studio (`omega dev`) so each cycle's stages show up there as runs.
// The bearer key is read from .omega/studio.key and is never logged.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_STUDIO_URL = "http://127.0.0.1:4318";

export interface StudioCycle {
  stateDir: string;
  final: boolean;
  issueRepo?: string;
}

export function studioCycleFile(stateDir: string, date: string): string {
  return join(stateDir, date, "studio-cycle.json");
}

/** Saved by night mode before a cycle's stages are started in Studio; read by the Studio entries. */
export function writeStudioCycle(stateDir: string, date: string, cycle: StudioCycle): void {
  const file = studioCycleFile(stateDir, date);
  mkdirSync(dirname(file), { recursive: true });
  // After a restart the same cycle is saved again: keep the run ids already started for it.
  const runs = readCycleRuns(file, cycle.stateDir);
  writeFileSync(file, `${JSON.stringify({ ...cycle, ...(Object.keys(runs).length > 0 ? { runs } : {}) })}\n`);
}

/** The run id per stage saved in the cycle file, only when the file is for this cycle's state dir. */
function readCycleRuns(file: string, cycleStateDir: string): Record<string, string> {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as { stateDir?: unknown; runs?: unknown };
    if (value.stateDir !== cycleStateDir || typeof value.runs !== "object" || value.runs === null) return {};
    return Object.fromEntries(Object.entries(value.runs).filter((pair): pair is [string, string] => typeof pair[1] === "string"));
  } catch {
    return {};
  }
}

function saveCycleRun(file: string, entry: string, id: string): void {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as { stateDir?: unknown; runs?: Record<string, string> };
    if (typeof value.stateDir !== "string") return;
    writeFileSync(file, `${JSON.stringify({ ...value, runs: { ...value.runs, [entry]: id } })}\n`);
  } catch {
    // no cycle file: nothing to reattach to later
  }
}

export function clearStudioCycle(stateDir: string, date: string): void {
  rmSync(studioCycleFile(stateDir, date), { force: true });
}

export function readStudioCycle(stateDir: string, date: string): StudioCycle | undefined {
  const file = studioCycleFile(stateDir, date);
  if (!existsSync(file)) return undefined;
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<StudioCycle>;
    if (typeof value.stateDir !== "string") return undefined;
    return { stateDir: value.stateDir, final: value.final === true, ...(typeof value.issueRepo === "string" ? { issueRepo: value.issueRepo } : {}) };
  } catch {
    return undefined;
  }
}

export interface StudioClient {
  /** Starts the entry as a Studio run, waits for it and returns what it output. A failed run throws. */
  runEntry(entry: string): Promise<JsonObject>;
}

function readSavedRun(file: string, entry: string): string | undefined {
  try {
    const runs = (JSON.parse(readFileSync(file, "utf8")) as { runs?: Record<string, unknown> }).runs;
    const id = runs?.[entry];
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}

function readKey(keyFile: string): string | undefined {
  try {
    const key = readFileSync(keyFile, "utf8").trim();
    return key === "" ? undefined : key;
  } catch {
    return undefined;
  }
}

/** A client when Studio answers `GET /studio/v1/info`, otherwise undefined. `runsFile` collects the ids of the runs started. */
export interface StudioOptions {
  /** Where the saved studio-cycle state lives; with it a restarted stage reattaches to its run. */
  cycle?: { stateDir: string; date: string };
  pollMs?: number;
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
const MAX_FETCH_RETRIES = 10;

export async function connectStudio(env: NodeJS.ProcessEnv = process.env, keyFile = ".omega/studio.key", runsFile?: string, options: StudioOptions = {}): Promise<StudioClient | undefined> {
  const pollMs = options.pollMs ?? 5000;
  const base = (env.NIGHT_WATCH_STUDIO_URL ?? DEFAULT_STUDIO_URL).replace(/\/+$/, "");
  const key = readKey(keyFile);
  if (key === undefined) return undefined;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, timeoutMs = 10_000): Promise<{ status: number; json: unknown }> => {
    const response = await fetch(`${base}/studio/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let json: unknown = text;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: response.status, json };
  };
  type RunBody = { status?: unknown; output?: { ok?: unknown; content?: unknown } };
  const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
  /** GET one run; a transient fetch error is retried up to 10 times. */
  const getRun = async (id: string): Promise<{ status: number; json: RunBody | null }> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const got = await call("GET", `/runs/${encodeURIComponent(id)}`);
        return { status: got.status, json: typeof got.json === "object" ? (got.json as RunBody | null) : null };
      } catch (error) {
        if (attempt >= MAX_FETCH_RETRIES) throw error;
        await sleep(pollMs);
      }
    }
  };
  try {
    const info = await call("GET", "/info", undefined, {}, 3000);
    if (info.status !== 200) return undefined;
  } catch {
    return undefined;
  }
  return {
    async runEntry(entry) {
      const cycleFile = options.cycle === undefined ? undefined : studioCycleFile(options.cycle.stateDir, options.cycle.date);
      let id: string | undefined;
      let run: RunBody | null = null;
      let httpStatus = 200;
      // A restart can leave this stage's run going in Studio: wait for it instead of starting a second one.
      const saved = cycleFile === undefined ? undefined : readSavedRun(cycleFile, entry);
      if (saved !== undefined) {
        try {
          const known = await getRun(saved);
          const status = known.json?.status;
          if (known.status < 300 && (status === "queued" || status === "running" || status === "succeeded")) {
            id = saved;
            run = known.json;
            httpStatus = known.status;
          }
        } catch {
          // unknown: start a new run
        }
      }
      if (id === undefined) {
        const started = await call("POST", "/runs", { entry, input: { input: `night-watch ${entry}` }, onCompletion: "keep" }, { prefer: "respond-async" });
        const startedId = (started.json as { id?: unknown } | null)?.id;
        if (started.status >= 300 || typeof startedId !== "string") throw new Error(`studio: could not start ${entry} (HTTP ${started.status})`);
        id = startedId;
        if (cycleFile !== undefined) saveCycleRun(cycleFile, entry, id);
        // The ids are kept so the supervisor can export each run's trace at the end.
        if (runsFile !== undefined) {
          mkdirSync(dirname(runsFile), { recursive: true });
          appendFileSync(runsFile, `${id}\n`);
        }
      }
      // Poll until the run ends: one long request is dropped by Node's fetch after 5 minutes.
      while (run === null || typeof run.status !== "string" || !TERMINAL.has(run.status)) {
        if (run !== null) await sleep(pollMs);
        const polled = await getRun(id);
        run = polled.json;
        httpStatus = polled.status;
        if (polled.status >= 300) break;
      }
      if (httpStatus >= 300 || run?.status !== "succeeded" || run.output?.ok === false) {
        throw new Error(`studio: run ${id} of ${entry} ${typeof run?.status === "string" ? run.status : `failed (HTTP ${httpStatus})`}`);
      }
      const content = run.output?.content;
      return typeof content === "object" && content !== null ? (content as JsonObject) : {};
    },
  };
}
