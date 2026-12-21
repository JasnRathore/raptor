import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { findBun } from "../src/tui-runtime.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bun = findBun();

test(
  "OpenTUI rendered UI tests (run under Bun)",
  { skip: bun === null ? "Bun >= 1.3.14 not found; skipping rendered OpenTUI tests" : false },
  () => {
    assert.ok(bun !== null);
    const result = spawnSync(bun.command, ["test", "./test/tui-render.bun.ts"], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
    });
    if (result.error) throw result.error;
    assert.equal(
      result.status,
      0,
      `bun test ./test/tui-render.bun.ts failed (status ${String(result.status)})\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
    );
    const stdout = String(result.stdout);
    const jsonPasses = (stdout.match(/"type":"test:pass"/g) ?? []).length;
    const plainPasses = /\b(\d+) pass\b/.exec(stdout);
    const passes = jsonPasses > 0 ? jsonPasses : plainPasses ? Number(plainPasses[1]) : 0;
    assert.ok(passes >= 12, "expected all rendered TUI tests to run and pass, saw:\n" + stdout);
    assert.doesNotMatch(stdout, /"type":"test:fail"|\b[1-9]\d* fail\b/);
  },
);
