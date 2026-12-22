import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createGh } from "../src/gh.ts";
import { runNightMode } from "../src/night-mode.ts";
import { runCollectorTool, runDetectorTool, runJudgeTool, runReporterTool, runReviewersTool } from "../src/studio.ts";
import { connectStudio, writeStudioCycle } from "../src/studio-client.ts";
import { DATE, scratch } from "./helpers.ts";

const KEY = "test-studio-key-0123456789";
const TOOLS: Record<string, { execute: (...args: never[]) => unknown }> = {
  collector: runCollectorTool,
  "conflict-detector": runDetectorTool,
  reviewers: runReviewersTool,
  judge: runJudgeTool,
  reporter: runReporterTool,
};

/** A Studio on a local port: the three calls night mode makes, and the real stage behind each entry. No other network. */
async function startFakeStudio(t: TestContext, failEntry?: string) {
  const entries: string[] = [];
  let polls = 0;
  /** `runningPolls`: the next GETs of a run say it is still running; `dropGets`: the next GETs lose the connection. */
  const control = { runningPolls: 0, dropGets: 0 };
  const runs = new Map<string, { status: string; output: unknown }>();
  const server: Server = createServer((req, res) => {
    const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: "unauthorized" });
    const path = (req.url ?? "").replace(/^\/studio\/v1/, "");
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      void (async () => {
        try {
        if (req.method === "GET" && path === "/info") return send(200, { name: "fake" });
        if (req.method === "POST" && path === "/runs") {
          const entry = (JSON.parse(body) as { entry: string }).entry;
          entries.push(entry);
          const id = `run_${entries.length}`;
          if (entry === failEntry) runs.set(id, { status: "failed", output: { ok: false } });
          else runs.set(id, { status: "succeeded", output: { ok: true, content: await (TOOLS[entry]?.execute as (...a: unknown[]) => unknown)({}, {}) } });
          return send(202, { id, status: "running" });
        }
        const match = /^\/runs\/([\w-]+)$/.exec(path);
        const run = match?.[1] === undefined ? undefined : runs.get(match[1]);
        if (req.method === "GET" && run) {
          if (control.dropGets > 0) {
            control.dropGets -= 1;
            return req.socket.destroy();
          }
          if (control.runningPolls > 0) {
            control.runningPolls -= 1;
            polls += 1;
            return send(200, { id: match?.[1], status: "running" });
          }
          return send(200, { id: match?.[1], ...run });
        }
        send(404, {});
        } catch (error) {
          send(500, { error: String(error) });
        }
      })();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const port = (server.address() as { port: number }).port;
  return { entries, runs, control, polls: () => polls, url: `http://127.0.0.1:${port}` };
}

function setup(t: TestContext) {
  const s = scratch(t);
  const env = { FAKE_GH_LOG: s.ghLog, NIGHT_WATCH_CONFIG: "night-watch.config.json", NIGHT_WATCH_DATE: DATE };
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  t.after(() => {
    for (const key of Object.keys(env)) delete process.env[key];
  });
  const before = process.cwd();
  process.chdir(s.dir);
  t.after(() => process.chdir(before));
  const keyFile = join(s.dir, "studio.key");
  writeFileSync(keyFile, `${KEY}\n`);
  return { s, keyFile, runsFile: join(s.dir, "studio-runs.txt") };
}

test("with Studio reachable, each cycle runs its five stages as Studio runs, in order, and the night is unchanged", async (t) => {
  const { s, keyFile, runsFile } = setup(t);
  const studio = await startFakeStudio(t);
  const client = await connectStudio({ NIGHT_WATCH_STUDIO_URL: studio.url }, keyFile, runsFile);
  assert.ok(client);

  const result = await runNightMode({ config: s.config, date: DATE, cycles: 2, everyMs: 50, gh: createGh(s.config.ghBin), studio: client });

  const order = ["collector", "conflict-detector", "reviewers", "judge", "reporter"];
  assert.deepEqual(studio.entries, [...order, ...order]);
  assert.equal(result.cycles, 2);
  assert.deepEqual(result.summaries.map((item) => [item.prsSeen, item.newReviews, item.reusedReviews]), [[3, 6, 0], [3, 0, 6]]);
  assert.ok(existsSync(result.markdownFile));
  assert.equal(readFileSync(runsFile, "utf8").trim().split("\n").length, 10, "run ids are kept for the trace export");
  assert.equal(existsSync(join(s.config.stateDir, DATE, "studio-cycle.json")), false, "the cycle pointer is removed at the end");
  const log = readFileSync(join(s.config.runsDir, `night-${DATE}.log`), "utf8");
  assert.match(log, /studio: reachable/);
  assert.doesNotMatch(log, new RegExp(KEY));
});

test("a failed Studio run is a failed stage", async (t) => {
  const { s, keyFile } = setup(t);
  const studio = await startFakeStudio(t, "judge");
  const client = await connectStudio({ NIGHT_WATCH_STUDIO_URL: studio.url }, keyFile);

  await assert.rejects(runNightMode({ config: s.config, date: DATE, cycles: 1, everyMs: 50, gh: createGh(s.config.ghBin), studio: client }), /judge failed/);
  assert.deepEqual(studio.entries, ["collector", "conflict-detector", "reviewers", "judge"]);
});

test("a run that takes longer than one poll is polled until it ends", async (t) => {
  const { keyFile } = setup(t);
  const studio = await startFakeStudio(t);
  studio.control.runningPolls = 3;
  const client = await connectStudio({ NIGHT_WATCH_STUDIO_URL: studio.url }, keyFile, undefined, { pollMs: 5 });
  assert.ok(client);

  await client.runEntry("collector");

  assert.equal(studio.polls(), 3);
  assert.deepEqual(studio.entries, ["collector"]);
});

test("a transient fetch error while polling is retried", async (t) => {
  const { keyFile } = setup(t);
  const studio = await startFakeStudio(t);
  const client = await connectStudio({ NIGHT_WATCH_STUDIO_URL: studio.url }, keyFile, undefined, { pollMs: 5 });
  assert.ok(client);

  studio.control.dropGets = 2;
  await client.runEntry("collector");
  assert.equal(studio.control.dropGets, 0);

  studio.control.dropGets = 11;
  await assert.rejects(client.runEntry("collector"), /fetch failed/);
});

test("a restarted stage reattaches to its run in Studio instead of starting a second one", async (t) => {
  const { s, keyFile } = setup(t);
  const studio = await startFakeStudio(t);
  const cycle = { stateDir: join(s.config.stateDir, DATE, "cycles", "1"), final: false };
  writeStudioCycle(s.config.stateDir, DATE, cycle);
  const client = await connectStudio({ NIGHT_WATCH_STUDIO_URL: studio.url }, keyFile, undefined, { pollMs: 5, cycle: { stateDir: s.config.stateDir, date: DATE } });
  assert.ok(client);

  // The first run is still going when the supervisor restarts.
  studio.runs.set("run_77", { status: "succeeded", output: { ok: true, content: { from: "first" } } });
  studio.control.runningPolls = 2;
  writeFileSync(join(s.config.stateDir, DATE, "studio-cycle.json"), `${JSON.stringify({ ...cycle, runs: { collector: "run_77" } })}\n`);
  writeStudioCycle(s.config.stateDir, DATE, cycle);
  assert.deepEqual(await client.runEntry("collector"), { from: "first" });
  assert.deepEqual(studio.entries, [], "no second run was started");

  // A run that failed is replaced by a new one, and the new id is saved.
  studio.runs.set("run_77", { status: "failed", output: { ok: false } });
  await client.runEntry("collector");
  assert.deepEqual(studio.entries, ["collector"]);
  const saved = JSON.parse(readFileSync(join(s.config.stateDir, DATE, "studio-cycle.json"), "utf8")) as { runs: Record<string, string> };
  assert.equal(saved.runs.collector, "run_1");
});

test("without Studio the night runs in-process and says so", async (t) => {
  const { s, keyFile } = setup(t);
  const client = await connectStudio({ NIGHT_WATCH_STUDIO_URL: "http://127.0.0.1:1" }, keyFile);
  assert.equal(client, undefined);

  const result = await runNightMode({ config: s.config, date: DATE, cycles: 1, everyMs: 50, gh: createGh(s.config.ghBin), studio: client ?? null });

  assert.equal(result.cycles, 1);
  assert.match(readFileSync(join(s.config.runsDir, `night-${DATE}.log`), "utf8"), /studio: not reachable, running in-process/);
});
