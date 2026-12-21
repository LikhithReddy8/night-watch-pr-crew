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
  writeFileSync(file, `${JSON.stringify(cycle)}\n`);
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

function readKey(keyFile: string): string | undefined {
  try {
    const key = readFileSync(keyFile, "utf8").trim();
    return key === "" ? undefined : key;
  } catch {
    return undefined;
  }
}

/** A client when Studio answers `GET /studio/v1/info`, otherwise undefined. `runsFile` collects the ids of the runs started. */
export async function connectStudio(env: NodeJS.ProcessEnv = process.env, keyFile = ".omega/studio.key", runsFile?: string): Promise<StudioClient | undefined> {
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
  try {
    const info = await call("GET", "/info", undefined, {}, 3000);
    if (info.status !== 200) return undefined;
  } catch {
    return undefined;
  }
  return {
    async runEntry(entry) {
      const started = await call("POST", "/runs", { entry, input: { input: `night-watch ${entry}` }, onCompletion: "keep" }, { prefer: "respond-async" });
      const id = (started.json as { id?: unknown } | null)?.id;
      if (started.status >= 300 || typeof id !== "string") throw new Error(`studio: could not start ${entry} (HTTP ${started.status})`);
      // The ids are kept so the supervisor can export each run's trace at the end.
      if (runsFile !== undefined) {
        mkdirSync(dirname(runsFile), { recursive: true });
        appendFileSync(runsFile, `${id}\n`);
      }
      // Join waits for the run to end; a stage can take a long time, so no short timeout here.
      const joined = await call("GET", `/runs/${encodeURIComponent(id)}/join`, undefined, {}, 3_600_000);
      const run = joined.json as { status?: unknown; output?: { ok?: unknown; content?: unknown } } | null;
      if (joined.status >= 300 || run?.status !== "succeeded" || run.output?.ok === false) {
        throw new Error(`studio: run ${id} of ${entry} ${typeof run?.status === "string" ? run.status : `failed (HTTP ${joined.status})`}`);
      }
      const content = run.output?.content;
      return typeof content === "object" && content !== null ? (content as JsonObject) : {};
    },
  };
}
