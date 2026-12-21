#!/usr/bin/env node
// Calls a running `omega dev` (see README, "Watch it in Omega Studio") and saves what Studio answers under docs/evidence/.
// Usage: node scripts/studio-evidence.mjs [port]   (run from the project folder; the key is read from .omega/studio.key)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

// Studio runs on this machine. Only a port is taken from the command line and the host is fixed, so the key in
// .omega/studio.key can never be sent anywhere else.
const port = Number(process.argv[2] ?? 4317);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("The Studio port must be a whole number from 1 to 65535.");
  process.exit(1);
}
const api = `http://127.0.0.1:${port}/studio/v1`;
const key = readFileSync(".omega/studio.key", "utf8").trim();
const out = "docs/evidence/studio";
mkdirSync(out, { recursive: true });

async function call(method, path, body) {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: response.status, json };
}

function save(name, request, result) {
  writeFileSync(`${out}/${name}.json`, `${JSON.stringify({ request, status: result.status, response: result.json }, null, 2)}\n`);
  console.log(`${String(result.status).padEnd(4)} ${request}  ->  ${out}/${name}.json`);
}

async function get(name, path) {
  const result = await call("GET", path);
  save(name, `GET /studio/v1${path}`, result);
  return result;
}

const entries = await get("entries", "/entries");
const ids = (entries.json.entries ?? []).map((entry) => entry.id).filter((id) => typeof id === "string" && /^[a-z0-9-]{1,40}$/.test(id));
for (const id of ids) await get(`graph-${id}`, `/entries/${id}/graph`);

// One real run of each stage, in crew order, so Studio has runs, checkpoints and history to show.
for (const id of ["collector", "conflict-detector", "reviewers", "judge", "reporter"]) {
  if (!ids.includes(id)) continue;
  // onCompletion "keep" puts the run on a thread, so its history can be read afterwards.
  const run = await call("POST", "/runs", { entry: id, input: { input: `night-watch ${id}` }, onCompletion: "keep" });
  save(`run-${id}`, `POST /studio/v1/runs {"entry":"${id}","onCompletion":"keep"}`, run);
  const runId = run.json?.id;
  if (typeof runId !== "string") continue;
  await get(`checkpoints-${id}`, `/runs/${runId}/checkpoints`);
  const threadId = run.json?.threadId;
  if (typeof threadId === "string") await get(`history-${id}`, `/threads/${threadId}/history`);
}
await get("runs", "/runs");
