import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import type { ExecResult } from "../src/sandbox.js";
import { Ui, formatPlanLabel, resultPreview } from "../src/ui.js";

function capture() {
  const out = new PassThrough();
  const err = new PassThrough();
  let stdout = "";
  let stderr = "";
  out.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  err.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return {
    out,
    err,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function ttyCapture() {
  const cap = capture();
  (cap.err as PassThrough & { isTTY?: boolean }).isTTY = true;
  return cap;
}

const okResult = (output: string, durationMs = 3100): ExecResult => ({
  output,
  hasOutput: output.length > 0,
  isError: false,
  logs: [],
  durationMs,
});

describe("resultPreview", () => {
  it("collapses whitespace, clips long output, and is empty for errors or no output", () => {
    assert.equal(resultPreview(okResult("hello\n  world  ")), "hello world");
    assert.equal(resultPreview(okResult("")), "");
    assert.equal(resultPreview({ ...okResult("x"), hasOutput: false }), "");
    assert.equal(resultPreview({ ...okResult("x"), isError: true, error: "boom" }), "");
    const long = resultPreview(okResult("abcdefghij".repeat(20)), 20);
    assert.equal(long.length, 20);
    assert.ok(long.endsWith("…"));
  });
});

describe("Ui stream split", () => {
  it("sends answers to out and all status output to err", () => {
    const cap = capture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false });
    ui.writeText("Hello ");
    ui.writeText("world.\n");
    ui.printBanner({ model: "claude-sonnet-5-5", workspaceRoot: "/w", autoApprove: false, email: "a@b.c", plan: "claude_free" });
    ui.printExec("text('hi');");
    ui.printToolTrace({ ok: true, text: "read a.txt" });
    ui.printExecResult(okResult("result text"));
    ui.printLog("console line");
    ui.printInfo("info line");
    ui.printWarning("warn line");
    ui.printError("error line");
    ui.printShellApprovalRequest("npm test", "/w");
    ui.printTurnSummary({ stopReason: "end_turn", requests: 2, execCalls: 1, durationMs: 1500, usage: null }, "claude-sonnet-5-5");

    assert.equal(cap.stdout, "Hello world.\n");
    assert.match(cap.stderr, /freecode · claude-sonnet-5-5 · claude\.ai/);
    assert.match(cap.stderr, /account a@b\.c · free plan/);
    assert.match(cap.stderr, /⏺ exec/);
    assert.match(cap.stderr, /│ read a\.txt/);
    assert.match(cap.stderr, /└ ✓ 3\.1s · result text/);
    assert.match(cap.stderr, /· console line/);
    assert.match(cap.stderr, /info line/);
    assert.match(cap.stderr, /warn line/);
    assert.match(cap.stderr, /error line/);
    assert.match(cap.stderr, /shell\.run/);
    assert.match(cap.stderr, /cwd \/w/);
    assert.match(cap.stderr, /claude-sonnet-5-5 · 2 req · 1 exec · 1\.5s/);
    assert.ok(!cap.stderr.includes("Hello"), "answer text never leaks into the status stream");
  });

  it("ensureNewline ends a partial answer line exactly once", () => {
    const cap = capture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false });
    ui.writeText("partial");
    ui.ensureNewline();
    ui.ensureNewline();
    ui.writeText("done\n");
    assert.equal(cap.stdout, "partial\ndone\n");
  });
});

describe("Ui exec rendering", () => {
  it("shows an exec header and a one-line output preview by default", () => {
    const cap = capture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false });
    const code = "const a = 1;\ntext('x'.repeat(300));";
    ui.printExec(code);
    ui.printExecResult(okResult(`${"x".repeat(300)}\nsecond line`));

    assert.match(cap.stderr, /⏺ exec/);
    assert.ok(!cap.stderr.includes("const a = 1"), "source is hidden without --verbose");
    assert.match(cap.stderr, /└ ✓ 3\.1s · x+…/);
    assert.ok(!cap.stderr.includes("second line"), "preview is one line");
    const previewLine = cap.stderr.split("\n").find((l) => l.includes("└")) ?? "";
    assert.ok(previewLine.length < 140, `preview line should be short, got ${previewLine.length}`);
  });

  it("--verbose shows the source and the full output", () => {
    const cap = capture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false, verbose: true });
    ui.printExec("const a = 1;\ntext(a);");
    ui.printExecResult(okResult("first line\nsecond line", 12));

    assert.match(cap.stderr, /│ const a = 1;/);
    assert.match(cap.stderr, /│ text\(a\);/);
    assert.match(cap.stderr, /→ first line/);
    assert.match(cap.stderr, /→ second line/);
  });

  it("renders errors with their detail lines and interrupts distinctly", () => {
    const cap = capture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false });
    ui.printExecResult({
      output: "",
      hasOutput: false,
      isError: true,
      error: "TypeError: nope\n  at exec.js:2:3",
      logs: [],
      durationMs: 250,
    });
    ui.printExecResult({
      output: "",
      hasOutput: false,
      isError: true,
      error: "Interrupted.",
      logs: [],
      durationMs: 90,
      aborted: true,
    });
    assert.match(cap.stderr, /└ ✗ TypeError: nope · 250ms/);
    assert.match(cap.stderr, /    at exec\.js:2:3/);
    assert.match(cap.stderr, /└ ⏹ interrupted · 90ms/);
  });

  it("--verbose shows the code block header even when output is empty", () => {
    const cap = capture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false, verbose: true });
    ui.printExecResult(okResult(""));
    assert.match(cap.stderr, /└ ✓ 3\.1s/);
    assert.ok(!cap.stderr.includes("→"));
  });
});

describe("Ui quiet mode", () => {
  it("keeps answers, warnings, errors and explicit command output", () => {
    const cap = capture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false, quiet: true });
    ui.printBanner({ model: "m", workspaceRoot: "/w", autoApprove: false });
    ui.printExec("text(1)");
    ui.printToolTrace({ ok: true, text: "read a.txt" });
    ui.printExecResult(okResult("hidden preview"));
    ui.printLog("hidden log");
    ui.printInfo("hidden info");
    ui.printTurnSummary({ stopReason: "end_turn", requests: 1, execCalls: 1, durationMs: 10, usage: null }, "m");
    ui.startSpinner("hidden spinner");
    ui.writeText("The answer.\n");

    ui.printWarning("careful");
    ui.printError("broken");
    ui.printInfo("command feedback", { force: true });
    ui.printHelp();

    assert.equal(cap.stdout, "The answer.\n");
    assert.ok(!cap.stderr.includes("workspace /w"), "banner is hidden");
    assert.ok(!cap.stderr.includes("⏺"), "exec header is hidden");
    assert.ok(!cap.stderr.includes("read a.txt"), "tool traces are hidden");
    assert.ok(!cap.stderr.includes("hidden"), "previews, logs, info, summaries and spinners are hidden");
    assert.match(cap.stderr, /careful/);
    assert.match(cap.stderr, /broken/);
    assert.match(cap.stderr, /command feedback/);
    assert.match(cap.stderr, /\/continue/);
  });
});

describe("Ui spinner", () => {
  it("is a no-op when stderr is not a TTY", () => {
    const cap = capture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false });
    ui.startSpinner("Connecting to claude.ai");
    ui.stopSpinner();
    assert.equal(cap.stderr, "");
  });

  it("renders phases in place, supports live detail text and hints", () => {
    const cap = ttyCapture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false });
    ui.startSpinner("Connecting to claude.ai");
    assert.match(cap.stderr, /Connecting to claude\.ai/);
    assert.ok(!cap.stderr.includes("Esc to interrupt"), "hint waits for its delay");

    // Phase change keeps the spinner running and replaces the label.
    ui.startSpinner("Claude is thinking");
    assert.match(cap.stderr, /Claude is thinking/);

    ui.stopSpinner();
    const before = cap.stderr.length;
    ui.startSpinner("Rate limited by claude.ai — retrying in", {
      detail: () => "7s left (attempt 2/3)",
      hint: "Esc to cancel",
      hintDelaySeconds: 0,
      showElapsed: false,
    });
    const last = cap.stderr.slice(before);
    assert.match(last, /Rate limited by claude\.ai — retrying in · 7s left \(attempt 2\/3\) · Esc to cancel/);
    assert.ok(!/· \d+s · Esc/.test(last.replace("7s left", "")), "the elapsed counter is hidden when showElapsed is false");
    ui.stopSpinner();
  });

  it("status lines printed while a spinner runs keep the spinner visible", () => {
    const cap = ttyCapture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false });
    ui.startSpinner("Running exec", { hintDelaySeconds: 0 });
    ui.printToolTrace({ ok: true, text: "read a.txt" });
    const tail = cap.stderr.slice(-200);
    assert.match(tail, /read a\.txt/);
    assert.match(tail, /Running exec/, "spinner is re-rendered after the status line");
    ui.stopSpinner();
  });

  it("suspends the spinner while a prompt waits and resumes it afterwards", async () => {
    const cap = ttyCapture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false });
    ui.startSpinner("Running exec", { hintDelaySeconds: 0 });
    const before = cap.stderr.length;
    const resume = ui.suspendSpinner();
    assert.ok(cap.stderr.slice(before).includes("\r\x1b[2K"), "the spinner line is cleared for the prompt");
    const suspendedAt = cap.stderr.length;

    // Status lines printed while suspended (e.g. the approval request) must not
    // redraw the spinner over the prompt.
    ui.printShellApprovalRequest("npm test", "/w");
    assert.match(cap.stderr.slice(suspendedAt), /shell\.run/);
    assert.ok(!cap.stderr.slice(suspendedAt).includes("Running exec"));
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.ok(!cap.stderr.slice(suspendedAt).includes("Running exec"), "no spinner frames while a prompt waits");

    resume();
    assert.match(cap.stderr.slice(suspendedAt), /Running exec/, "the spinner is back after the prompt");
    ui.stopSpinner();
  });

  it("a stopped spinner is not revived by an old resume callback", async () => {
    const cap = ttyCapture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false });
    ui.startSpinner("Running exec");
    const resume = ui.suspendSpinner();
    const suspendedAt = cap.stderr.length;
    ui.stopSpinner();
    resume();
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.ok(!cap.stderr.slice(suspendedAt).includes("Running exec"));
  });

  it("a spinner started while suspended appears only after the resume", () => {
    const cap = ttyCapture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false });
    const resume = ui.suspendSpinner();
    ui.startSpinner("Running exec");
    assert.ok(!cap.stderr.includes("Running exec"), "nothing is drawn while suspended");
    resume();
    assert.match(cap.stderr, /Running exec/);
    ui.stopSpinner();
  });

  it("a spinner is cleared when an answer starts streaming", () => {
    const cap = ttyCapture();
    const ui = new Ui({ out: cap.out, err: cap.err, color: false });
    ui.startSpinner("Claude is writing");
    ui.writeText("Hello");
    const after = cap.stderr.lastIndexOf("\r\x1b[2K");
    assert.ok(after >= 0);
    assert.equal(cap.stderr.slice(after + "\r\x1b[2K".length), "", "nothing is drawn after the clear");
  });
});

describe("formatPlanLabel", () => {
  it("maps plan ids to short labels", () => {
    assert.equal(formatPlanLabel("claude_free"), "free");
    assert.equal(formatPlanLabel("claude_pro"), "pro");
    assert.equal(formatPlanLabel("claude_max_5x"), "max 5x");
    assert.equal(formatPlanLabel("claude_team_custom"), "team custom");
    assert.equal(formatPlanLabel("claude_"), "unknown");
  });
});
