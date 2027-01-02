import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";

test("import boundaries, no-comments, and no-quick-fix-timer checks pass", () => {
  const out = execFileSync(process.execPath, [path.join(process.cwd(), "scripts", "verify-boundaries.mjs")], {
    cwd: process.cwd(),
    encoding: "utf8"
  });
  assert.match(out, /Boundary checks passed/);
});
