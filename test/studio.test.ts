import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as studio from "../src/studio.ts";
import { ROOT } from "./helpers.ts";

interface ManifestEntry {
  id: string;
  kind: string;
  module: string;
  export: string;
}

const manifest = JSON.parse(readFileSync(join(ROOT, "omega.studio.json"), "utf8")) as { entries: ManifestEntry[] };

test("omega.studio.json lists the crew workflows in order", () => {
  assert.deepEqual(
    manifest.entries.map((entry) => entry.id),
    ["collector", "conflict-detector", "reviewers", "judge", "reporter"],
  );
});

test("every manifest entry points at a workflow export of src/studio.ts", () => {
  for (const entry of manifest.entries) {
    assert.equal(entry.kind, "workflow");
    assert.equal(entry.module, "./src/studio.ts");
    const exported = (studio as Record<string, unknown>)[entry.export] as
      | { workflow?: { id?: string; nodes?: { id: string }[] } }
      | undefined;
    assert.ok(exported?.workflow, `${entry.export} is not exported`);
    assert.equal(exported.workflow.id, entry.id);
    assert.deepEqual(exported.workflow.nodes?.map((node) => node.id).slice(0, 1), ["input"]);
    assert.equal(exported.workflow.nodes?.at(-1)?.id, "final");
  }
});
