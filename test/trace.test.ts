import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { countDiffLines, countLineDelta, formatToolTrace } from "../src/trace.js";

describe("countDiffLines", () => {
  it("counts added and removed lines, ignoring file headers", () => {
    const diff = [
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,2 +1,2 @@",
      " same",
      "-old",
      "+new",
      "+extra",
    ].join("\n");
    assert.deepEqual(countDiffLines(diff), { added: 2, removed: 1 });
    assert.deepEqual(countDiffLines(""), { added: 0, removed: 0 });
  });
});

describe("countLineDelta", () => {
  it("counts changed lines between two snippets", () => {
    assert.deepEqual(countLineDelta("a\nb\nc", "a\nB\nc"), { added: 1, removed: 1 });
    assert.deepEqual(countLineDelta("a\nb", "a\nb\nc\nd"), { added: 2, removed: 0 });
    assert.deepEqual(countLineDelta("a\nb\nc", "a"), { added: 0, removed: 2 });
    assert.deepEqual(countLineDelta("same", "same"), { added: 0, removed: 0 });
    assert.deepEqual(countLineDelta("", "x\ny"), { added: 2, removed: 0 });
    assert.deepEqual(countLineDelta("x\ny", ""), { added: 0, removed: 2 });
  });

  it("finds the longest common subsequence, not just positional matches", () => {
    // "middle" moved: LCS is 2 lines ("top", "bottom"), so 1 added and 1 removed.
    assert.deepEqual(countLineDelta("top\nmiddle\nbottom", "top\nbottom\nmiddle"), { added: 1, removed: 1 });
  });
});

describe("formatToolTrace", () => {
  it("formats successful file tool calls", () => {
    assert.equal(
      formatToolTrace({ name: "fs.readFile", args: { path: "src/a.ts" }, ok: true, ms: 3 }).text,
      "read src/a.ts",
    );
    assert.equal(
      formatToolTrace({
        name: "fs.editFile",
        args: { path: "src/a.ts", oldString: "one\ntwo\nthree", newString: "one\nTWO\nthree\nfour" },
        ok: true,
        ms: 658,
        result: { path: "src/a.ts", replacements: 1 },
      }).text,
      "edit src/a.ts +2 −1 · 658ms",
    );
    assert.equal(
      formatToolTrace({
        name: "fs.editFile",
        args: { path: "src/a.ts", oldString: "x", newString: "y", replaceAll: true },
        ok: true,
        ms: 4,
        result: { path: "src/a.ts", replacements: 4 },
      }).text,
      "edit src/a.ts +1 −1 ×4",
    );
    assert.equal(
      formatToolTrace({
        name: "fs.writeFile",
        args: { path: "out/result.txt", content: "a\nb\n" },
        ok: true,
        ms: 190,
        result: { path: "out/result.txt", bytes: 4, created: true },
      }).text,
      "write out/result.txt (new, 2 lines) · 190ms",
    );
    assert.equal(
      formatToolTrace({
        name: "fs.writeFile",
        args: { path: "out/empty.txt", content: "" },
        ok: true,
        ms: 1,
        result: { path: "out/empty.txt", bytes: 0, created: true },
      }).text,
      "write out/empty.txt (new, 0 lines)",
    );
    assert.equal(
      formatToolTrace({
        name: "fs.writeFile",
        args: { path: "out/result.txt", content: "a" },
        ok: true,
        ms: 1,
        result: { path: "out/result.txt", bytes: 1, created: false },
      }).text,
      "write out/result.txt (overwritten, 1 line)",
    );
    assert.equal(
      formatToolTrace({ name: "fs.listDir", args: {}, ok: true, ms: 1 }).text,
      "list .",
    );
    assert.equal(
      formatToolTrace({ name: "fs.listDir", args: { path: "src/tools" }, ok: true, ms: 1 }).text,
      "list src/tools",
    );
  });

  it("formats glob and grep calls", () => {
    assert.equal(
      formatToolTrace({ name: "fs.glob", args: { pattern: "src/**/*.ts" }, ok: true, ms: 1 }).text,
      "glob src/**/*.ts",
    );
    assert.equal(
      formatToolTrace({ name: "fs.glob", args: { pattern: ["*.ts", "*.js"] }, ok: true, ms: 1 }).text,
      "glob *.ts, *.js",
    );
    assert.equal(
      formatToolTrace({ name: "fs.grep", args: { pattern: "timeout\\s*\\(", ignoreCase: true, path: "src" }, ok: true, ms: 1 }).text,
      "grep /timeout\\s*\\(/i in src",
    );
    assert.equal(
      formatToolTrace({ name: "fs.grep", args: { pattern: "TODO" }, ok: true, ms: 1 }).text,
      "grep /TODO/",
    );
  });

  it("formats shell calls with exit code or termination state and duration", () => {
    assert.equal(
      formatToolTrace({
        name: "shell.run",
        args: { command: "npm test" },
        ok: true,
        ms: 1234,
        result: { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false, truncated: false },
      }).text,
      "shell npm test · exit 0 · 1.2s",
    );
    assert.equal(
      formatToolTrace({
        name: "shell.run",
        args: { command: "sleep 30" },
        ok: true,
        ms: 500,
        result: { exitCode: null, timedOut: true, aborted: false },
      }).text,
      "shell sleep 30 · timed out · 500ms",
    );
    assert.equal(
      formatToolTrace({
        name: "shell.run",
        args: { command: "sleep 30" },
        ok: true,
        ms: 500,
        result: { exitCode: null, timedOut: false, aborted: true },
      }).text,
      "shell sleep 30 · interrupted · 500ms",
    );
  });

  it("formats git status, diff and log calls", () => {
    assert.equal(
      formatToolTrace({
        name: "git.status",
        args: {},
        ok: true,
        ms: 5,
        result: {
          branch: "main",
          detached: false,
          staged: [{ path: "a.txt", status: "M" }],
          unstaged: [{ path: "b.txt", status: "M" }],
          untracked: ["c.txt"],
          conflicted: [],
          clean: false,
        },
      }).text,
      "git status · main · 2 changed · 1 untracked",
    );
    assert.equal(
      formatToolTrace({ name: "git.status", args: {}, ok: true, ms: 5, result: { branch: "main", detached: false, clean: true } }).text,
      "git status · main · clean",
    );
    assert.equal(
      formatToolTrace({ name: "git.status", args: {}, ok: true, ms: 5, result: { branch: null, detached: true, clean: true } }).text,
      "git status · detached · clean",
    );
    assert.equal(
      formatToolTrace({ name: "git.status", args: {}, ok: false, ms: 5, error: "git.status: not a git repository" }).text,
      "git status — git.status: not a git repository",
    );
    assert.equal(
      formatToolTrace({
        name: "git.diff",
        args: { staged: true, ref: "HEAD~1", path: "src/a.ts" },
        ok: true,
        ms: 4,
        result: { diff: "--- a/src/a.ts\n+++ b/src/a.ts\n-old\n+new\n+more\n", truncated: false },
      }).text,
      "git diff --staged HEAD~1 src/a.ts · +2 −1",
    );
    assert.equal(
      formatToolTrace({ name: "git.diff", args: {}, ok: true, ms: 4, result: { diff: "", truncated: false } }).text,
      "git diff · no changes",
    );
    assert.equal(
      formatToolTrace({
        name: "git.diff",
        args: { path: "big.txt" },
        ok: true,
        ms: 4,
        result: { diff: "-a\n+b\n", truncated: true },
      }).text,
      "git diff big.txt · +1 −1 (truncated)",
    );
    assert.equal(
      formatToolTrace({
        name: "git.log",
        args: { limit: 2 },
        ok: true,
        ms: 8,
        result: { commits: [{ hash: "a" }, { hash: "b" }] },
      }).text,
      "git log · 2 commits",
    );
    assert.equal(
      formatToolTrace({
        name: "git.log",
        args: { ref: "main", path: "a.txt" },
        ok: true,
        ms: 8,
        result: { commits: [{ hash: "a" }] },
      }).text,
      "git log main a.txt · 1 commit",
    );
  });

  it("formats web fetch calls", () => {
    assert.equal(
      formatToolTrace({
        name: "web.fetch",
        args: { url: "https://example.com/docs" },
        ok: true,
        ms: 120,
        result: { status: 200, text: "hello", truncated: false },
      }).text,
      "web fetch https://example.com/docs · HTTP 200 · 5 chars",
    );
    assert.equal(
      formatToolTrace({
        name: "web.fetch",
        args: { url: "http://127.0.0.1:9999/large" },
        ok: true,
        ms: 5,
        result: { status: 404, text: "x".repeat(20), truncated: true },
      }).text,
      "web fetch http://127.0.0.1:9999/large · HTTP 404 · 20 chars · truncated",
    );
    assert.match(
      formatToolTrace({
        name: "web.fetch",
        args: { url: "https://example.com" },
        ok: false,
        ms: 50,
        error: "web.fetch: request failed: ENOTFOUND example.invalid",
      }).text,
      /^web fetch https:\/\/example\.com — web\.fetch: request failed/,
    );
  });

  it("formats ask.user calls", () => {
    assert.equal(
      formatToolTrace({
        name: "ask.user",
        args: { question: "Which database should I use?", options: ["Postgres", "SQLite"] },
        ok: true,
        ms: 2500,
        result: { answer: "SQLite" },
      }).text,
      "ask Which database should I use? · 2 options · answered: SQLite",
    );
    assert.equal(
      formatToolTrace({
        name: "ask.user",
        args: { question: "Name?" },
        ok: true,
        ms: 10,
        result: { answer: "api" },
      }).text,
      "ask Name? · answered: api",
    );
    assert.equal(
      formatToolTrace({
        name: "ask.user",
        args: { question: "Continue?" },
        ok: false,
        ms: 5,
        error: "ask.user: the user cancelled the question without answering.",
      }).text,
      "ask Continue? — ask.user: the user cancelled the question without answering.",
    );
  });

  it("formats agent.run calls", () => {
    assert.equal(
      formatToolTrace({
        name: "agent.run",
        args: { prompt: "Inspect the parser\nThen report" },
        ok: true,
        ms: 1800,
        result: { text: "report", stopReason: "end_turn", requests: 2, execCalls: 1 },
      }).text,
      "agent Inspect the parser · 2 requests · 1 exec",
    );
    assert.equal(
      formatToolTrace({
        name: "agent.run",
        args: { prompt: "Keep going" },
        ok: true,
        ms: 500,
        result: { text: "", stopReason: "max_turns", requests: 1, execCalls: 1 },
      }).text,
      "agent Keep going · 1 request · 1 exec · max_turns",
    );
    assert.equal(
      formatToolTrace({
        name: "agent.run",
        args: { prompt: "x".repeat(120) },
        ok: false,
        ms: 5,
        error: "agent.run: interrupted",
      }).text,
      `agent ${"x".repeat(79)}… — agent.run: interrupted`,
    );
  });

  it("formats diagnostics.run calls", () => {
    assert.equal(
      formatToolTrace({
        name: "diagnostics.run",
        args: {},
        ok: true,
        ms: 150,
        result: {
          packageManager: "pnpm",
          package: { name: "demo", scripts: { test: "vitest", build: "tsc", lint: "eslint ." } },
        },
      }).text,
      "diagnostics · pnpm · 3 scripts",
    );
    assert.equal(
      formatToolTrace({
        name: "diagnostics.run",
        args: {},
        ok: true,
        ms: 4,
        result: { packageManager: "yarn", package: null },
      }).text,
      "diagnostics · yarn",
    );
    assert.equal(
      formatToolTrace({
        name: "diagnostics.run",
        args: {},
        ok: true,
        ms: 150,
        result: { packageManager: null, package: null },
      }).text,
      "diagnostics · 150ms",
    );
    assert.equal(
      formatToolTrace({ name: "diagnostics.run", args: {}, ok: true, ms: 2, result: { packageManager: null, package: null } }).text,
      "diagnostics",
    );
    assert.equal(
      formatToolTrace({
        name: "diagnostics.run",
        args: {},
        ok: false,
        ms: 2,
        error: "diagnostics.run: boom",
      }).text,
      "diagnostics — diagnostics.run: boom",
    );
  });

  it("marks failed calls with the reason", () => {
    const trace = formatToolTrace({
      name: "fs.readFile",
      args: { path: "missing.txt" },
      ok: false,
      ms: 2,
      error: "fs.readFile: file not found: missing.txt",
    });
    assert.equal(trace.ok, false);
    assert.equal(trace.text, "read missing.txt — fs.readFile: file not found: missing.txt");

    const noError = formatToolTrace({ name: "fs.readFile", args: { path: "a.ts" }, ok: false, ms: 2 });
    assert.equal(noError.text, "read a.ts");

    const shellDenied = formatToolTrace({
      name: "shell.run",
      args: { command: "rm -rf build" },
      ok: false,
      ms: 40,
      error: "shell.run: the user did not approve this command, so it was not run: rm -rf build\nsecond line",
    });
    assert.equal(shellDenied.ok, false);
    assert.match(shellDenied.text, /^shell rm -rf build — shell\.run: the user did not approve this command/);
    assert.ok(!shellDenied.text.includes("\n"), "traces stay on one line");
  });

  it("keeps unknown tools readable and clips huge arguments", () => {
    assert.equal(formatToolTrace({ name: "custom.thing", args: {}, ok: true, ms: 1 }).text, "custom.thing");
    const long = formatToolTrace({
      name: "shell.run",
      args: { command: `echo ${"x".repeat(200)}` },
      ok: true,
      ms: 1,
      result: { exitCode: 0 },
    });
    assert.ok(long.text.length < 120, `trace should be clipped, got ${long.text.length} chars`);
    assert.ok(long.text.includes("…"));
  });
});
