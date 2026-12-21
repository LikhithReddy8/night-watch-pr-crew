import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createGh } from "../src/gh.ts";
import { runNightMode } from "../src/night-mode.ts";
import { runCollectorTool, runDetectorTool, runJudgeTool, runReporterTool, runReviewersTool } from "../src/studio.ts";
import { connectStudio } from "../src/studio-client.ts";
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
        const join = /^\/runs\/([\w-]+)\/join$/.exec(path);
        const run = join?.[1] === undefined ? undefined : runs.get(join[1]);
        if (req.method === "GET" && run) return send(200, { id: join?.[1], ...run });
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
  return { entries, url: `http://127.0.0.1:${port}` };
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

test("without Studio the night runs in-process and says so", async (t) => {
  const { s, keyFile } = setup(t);
  const client = await connectStudio({ NIGHT_WATCH_STUDIO_URL: "http://127.0.0.1:1" }, keyFile);
  assert.equal(client, undefined);

  const result = await runNightMode({ config: s.config, date: DATE, cycles: 1, everyMs: 50, gh: createGh(s.config.ghBin), studio: client ?? null });

  assert.equal(result.cycles, 1);
  assert.match(readFileSync(join(s.config.runsDir, `night-${DATE}.log`), "utf8"), /studio: not reachable, running in-process/);
});
