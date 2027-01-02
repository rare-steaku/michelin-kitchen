import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";

test("state-chart BFS reachability and 5000-step deterministic fuzzing pass", () => {
  const out = execFileSync(process.execPath, [path.join(process.cwd(), "scripts", "verify-statechart.mjs")], {
    cwd: process.cwd(),
    encoding: "utf8"
  });
  assert.match(out, /State-chart verification passed/);
});
