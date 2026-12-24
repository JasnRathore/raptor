/**
 * Rendered OpenTUI tests. These run under Bun (see test/tui-render.test.ts,
 * which spawns `bun test test/tui-render.bun.ts` from the Node test suite).
 */
import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { startFakeClaude } from "./fake-claude.js";
import { runDaemonTui } from "../src/daemon-tui.js";
import { daemonListSessions, daemonStopSession, liveDaemon, readDaemonInfo } from "../src/daemon.js";
import { createTuiApp, type TuiApp } from "../src/tui.ts";

interface Harness {
  setup: TestRendererSetup;
  app: TuiApp;
  dumped: () => string;
  frame: () => Promise<string>;
  close: () => Promise<void>;
}

async function makeHarness(
  opts: { history?: string[]; dumpOnClose?: boolean; width?: number; height?: number; maxTranscriptEntries?: number } = {},
): Promise<Harness> {
  const setup = await createTestRenderer({
    width: opts.width ?? 100,
    height: opts.height ?? 30,
    kittyKeyboard: true,
    exitOnCtrlC: false,
  });
  let out = "";
  const err = new Writable({
    write(chunk, _enc, cb) {
      out += String(chunk);
      cb();
    },
  });
  const app = createTuiApp(setup.renderer, {
    err,
    history: opts.history ?? [],
    dumpOnClose: opts.dumpOnClose ?? false,
    ...(opts.maxTranscriptEntries !== undefined ? { maxTranscriptEntries: opts.maxTranscriptEntries } : {}),
  });
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    app.close();
    await app.closed;
    await setup.dispose();
  };
  return {
    setup,
    app,
    dumped: () => out,
    frame: async () => {
      await setup.flush();
      return setup.captureCharFrame();
    },
    close,
  };
}

test("renders header, transcript, spinner and typed status", async () => {
  const h = await makeHarness();
  try {
    const { app, setup } = h;
    app.ui.updateChrome({
      model: "claude-sonnet-4-6",
      account: "tester@example.com · free plan",
      workspaceRoot: "D:\\projects\\claude-code",
    });
    app.ui.printBanner({
      model: "claude-sonnet-4-6",
      workspaceRoot: "D:\\projects\\claude-code",
      autoApprove: false,
      email: "tester@example.com",
      plan: "claude_free",
      customEndpoint: true,
    });
    app.ui.updateChrome({ mode: "plan", thinking: true, effort: "high", contextPercent: 73, autoApprove: false });
    app.ui.printInfo("info line");
    app.ui.printWarning("warn line");
    app.ui.printError("error line");
    app.ui.writeText("assistant stream");
    let frame = await h.frame();
    assert.match(frame, /Plan · claude-sonnet-4-6 · thinking · effort high · ctx 73%/);
    assert.match(frame, /custom endpoint/);
    assert.match(frame, /tester@example\.com · free plan/);
    assert.match(frame, /D:\\projects\\claude-code/);
    assert.match(frame, /info line/);
    assert.match(frame, /warn line/);
    assert.match(frame, /error line/);
    assert.match(frame, /assistant stream/);

    app.ui.printExec("const x = 1;");
    app.ui.printExecResult({ isError: false, hasOutput: true, output: "ok", logs: [], durationMs: 12 });
    frame = await h.frame();
    assert.match(frame, /▸ exec/);
    assert.match(frame, /✓/);

    app.ui.startSpinner("Claude is thinking", { hintDelaySeconds: 0 });
    frame = await h.frame();
    assert.match(frame, /Claude is thinking/);
    assert.match(frame, /Esc to interrupt/);
    const resume = app.ui.suspendSpinner();
    frame = await h.frame();
    assert.doesNotMatch(frame, /Claude is thinking/);
    resume();
    frame = await h.frame();
    assert.match(frame, /Claude is thinking/);
    app.ui.stopSpinner();
    frame = await h.frame();
    assert.match(frame, /Enter send/);
    assert.equal(setup.captureCharFrame().split("\n").slice(0, -1).length, 30);
  } finally {
    await h.close();
  }
});

test("composer collects a reply and supports Shift+Enter newlines", async () => {
  const h = await makeHarness();
  try {
    const { app, setup } = h;
    const answer = app.reader.question("› ", { kind: "main" });
    await setup.mockInput.typeText("line one");
    setup.mockInput.pressEnter({ shift: true });
    await setup.mockInput.typeText("line two");
    await setup.flush();
    let frame = await h.frame();
    assert.match(frame, /line one/);
    assert.match(frame, /line two/);
    setup.mockInput.pressEnter();
    assert.equal(await answer, "line one\nline two");
    frame = await h.frame();
    assert.match(frame, /› line one/);
    assert.equal(app.reader.pendingQuestionKind, null);
    assert.deepEqual(app.reader.getHistory(), ["line one\nline two"]);
  } finally {
    await h.close();
  }
});

test("input typed while a turn runs is queued FIFO and echoed once", async () => {
  const h = await makeHarness();
  try {
    const { app, setup } = h;
    await setup.mockInput.typeText("queued one");
    setup.mockInput.pressEnter();
    await setup.mockInput.typeText("queued two");
    setup.mockInput.pressEnter();
    await setup.flush();
    assert.equal(app.reader.queuedCount, 2);
    let frame = await h.frame();
    assert.match(frame, /› queued one/);
    assert.match(frame, /› queued two/);
    // A blank submit is ignored.
    setup.mockInput.pressEnter();
    assert.equal(app.reader.queuedCount, 2);
    assert.equal(await app.reader.question("› ", { kind: "main" }), "queued one");
    assert.equal(await app.reader.question("› ", { kind: "main" }), "queued two");
    assert.equal(app.reader.queuedCount, 0);
    await setup.flush();
    frame = await h.frame();
    assert.equal((frame.match(/› queued one/g) ?? []).length, 1);
    assert.equal((frame.match(/› queued two/g) ?? []).length, 1);
  } finally {
    await h.close();
  }
});

test("history navigation with Up/Down keeps the draft", async () => {
  const h = await makeHarness({ history: ["first", "second"] });
  try {
    const { app, setup } = h;
    const pending = app.reader.question("› ", { kind: "main" });
    await setup.mockInput.typeText("draft");
    setup.mockInput.pressArrow("up");
    await setup.flush();
    assert.equal(app.composer.plainText, "second");
    setup.mockInput.pressArrow("up");
    await setup.flush();
    assert.equal(app.composer.plainText, "first");
    setup.mockInput.pressArrow("up");
    await setup.flush();
    assert.equal(app.composer.plainText, "first");
    setup.mockInput.pressArrow("down");
    await setup.flush();
    assert.equal(app.composer.plainText, "second");
    setup.mockInput.pressArrow("down");
    await setup.flush();
    assert.equal(app.composer.plainText, "draft");
    // A multi-line draft keeps Up/Down for cursor movement until browsing.
    setup.mockInput.pressEnter({ shift: true });
    await setup.mockInput.typeText("more");
    setup.mockInput.pressArrow("up");
    await setup.flush();
    assert.equal(app.composer.plainText, "draft\nmore");
    assert.equal(app.reader.pendingQuestionKind, "main");

    // Submitting pushes the entry and resets browsing.
    app.composer.gotoBufferEnd();
    await setup.mockInput.typeText("!");
    setup.mockInput.pressEnter();
    assert.equal(await pending, "draft\nmore!");
    assert.deepEqual(app.reader.getHistory(), ["first", "second", "draft\nmore!"]);
    // Immediate duplicate is not added twice.
    const second = app.reader.question("› ", { kind: "main" });
    await setup.mockInput.typeText("again");
    setup.mockInput.pressEnter();
    assert.equal(await second, "again");
    const third = app.reader.question("› ", { kind: "main" });
    app.reader.close();
    app.reader.cancelPending();
    assert.equal(await third, null);
  } finally {
    await h.close();
  }
});

test("approval modal opens, takes input, and respects Esc/Ctrl+C rules", async () => {
  const h = await makeHarness();
  try {
    const { app, setup } = h;
    let escapes = 0;
    let interrupts = 0;
    app.reader.onEscape = () => {
      escapes++;
    };
    app.reader.onInterrupt = () => {
      interrupts++;
    };

    // Esc with nothing pending reaches onEscape.
    setup.mockInput.pressEscape();
    await setup.flush();
    assert.equal(escapes, 1);

    // Esc while the main composer is waiting is ignored.
    const main = app.reader.question("› ", { kind: "main" });
    setup.mockInput.pressEscape();
    await setup.flush();
    assert.equal(escapes, 1);
    await setup.mockInput.typeText("typed");
    setup.mockInput.pressEnter();
    assert.equal(await main, "typed");

    app.ui.printShellApprovalRequest("echo hi", "D:\\work");
    const approval = app.reader.question("  Allow? yes · no › ", { kind: "approval" });
    await setup.flush();
    let frame = await h.frame();
    assert.match(frame, /shell approval/);
    assert.match(frame, /Allow\? yes · no/);
    assert.equal(app.reader.pendingQuestionKind, "approval");

    // Esc does not cancel an approval prompt.
    setup.mockInput.pressEscape();
    await setup.flush();
    assert.equal(app.reader.pendingQuestionKind, "approval");

    // Ctrl+C clears typed modal input first, then interrupts.
    await setup.mockInput.typeText("y");
    await setup.flush();
    assert.match(await h.frame(), /│ › y/);
    setup.mockInput.pressCtrlC();
    await setup.flush();
    assert.equal(interrupts, 0);
    assert.equal(app.reader.pendingQuestionKind, "approval");
    assert.doesNotMatch(await h.frame(), /│ › y/);
    setup.mockInput.pressCtrlC();
    await setup.flush();
    assert.equal(interrupts, 1);
    assert.equal(app.reader.pendingQuestionKind, "approval");

    // Still usable after Ctrl+C cleared it.
    await setup.mockInput.typeText("y");
    setup.mockInput.pressEnter();
    assert.equal(await approval, "y");
    frame = await h.frame();
    assert.equal(app.reader.pendingQuestionKind, null);
    assert.doesNotMatch(frame, /shell approval/);
    // Composer is focused again.
    const next = app.reader.question("› ", { kind: "main" });
    await setup.mockInput.typeText("after");
    setup.mockInput.pressEnter();
    assert.equal(await next, "after");
  } finally {
    await h.close();
  }
});

test("ask modal cancels on Esc and cancelPending hides it while keeping composer text", async () => {
  const h = await makeHarness();
  try {
    const { app, setup } = h;
    const ask = app.reader.question("  Answer [yes] > ", { kind: "ask", escape: "cancel", remember: false });
    await setup.flush();
    let frame = await h.frame();
    assert.match(frame, / question /);
    assert.match(frame, /Answer \[yes\]/);
    setup.mockInput.pressEscape();
    assert.equal(await ask, null);
    await setup.flush();
    frame = await h.frame();
    assert.doesNotMatch(frame, / question /);

    // Type in the composer, open a modal, cancel it, and the draft survives.
    await setup.mockInput.typeText("keep");
    await setup.flush();
    const approval = app.reader.question("Run it? › ", { kind: "approval" });
    await setup.flush();
    await setup.mockInput.typeText("n");
    await setup.flush();
    app.reader.cancelPending();
    assert.equal(await approval, null);
    await setup.flush();
    frame = await h.frame();
    assert.doesNotMatch(frame, / file change |shell approval/);
    assert.match(frame, /┃ keep/);
    await setup.mockInput.typeText("!");
    await setup.flush();
    const main = app.reader.question("› ", { kind: "main" });
    setup.mockInput.pressEnter();
    assert.equal(await main, "keep!");
  } finally {
    await h.close();
  }
});

test("secret modal masks typed text, supports backspace/paste, and never echoes the value", async () => {
  const h = await makeHarness();
  try {
    const { app, setup } = h;
    const secret = app.reader.question("  sessionKey › ", { kind: "secret", mask: true });
    await setup.flush();
    await setup.mockInput.typeText("sk-ant-123");
    await setup.flush();
    let frame = await h.frame();
    assert.match(frame, / claude\.ai sign in /);
    assert.doesNotMatch(frame, /sk-ant/);
    assert.match(frame, /› •{10}/);

    setup.mockInput.pressBackspace();
    await setup.flush();
    frame = await h.frame();
    assert.match(frame, /› •{9}/);

    // Bracketed paste into the hidden buffer.
    await setup.mockInput.pasteBracketedText("XYZ");
    await setup.flush();
    frame = await h.frame();
    assert.doesNotMatch(frame, /XYZ/);
    assert.match(frame, /› •{12}/);
    setup.mockInput.pressEnter();
    assert.equal(await secret, "sk-ant-12XYZ");
    frame = await h.frame();
    assert.doesNotMatch(frame, / claude\.ai sign in /);
    assert.doesNotMatch(frame, /XYZ/);
  } finally {
    await h.close();
  }
});

test("Ctrl+C clears the secret first, then interrupts; Ctrl+D closes the reader", async () => {
  const h = await makeHarness();
  try {
    const { app, setup } = h;
    let interrupts = 0;
    app.reader.onInterrupt = () => {
      interrupts++;
    };
    const secret = app.reader.question("sessionKey › ", { kind: "secret", mask: true });
    await setup.mockInput.typeText("abc");
    await setup.flush();
    assert.match(await h.frame(), /› •{3}/);
    setup.mockInput.pressCtrlC();
    await setup.flush();
    assert.equal(interrupts, 0);
    assert.doesNotMatch(await h.frame(), /› •/);
    setup.mockInput.pressCtrlC();
    await setup.flush();
    assert.equal(interrupts, 1);
    assert.equal(app.reader.pendingQuestionKind, "secret");
    // Finish this modal so the next test starts clean.
    await setup.mockInput.typeText("ok");
    setup.mockInput.pressEnter();
    assert.equal(await secret, "ok");

    const pending = app.reader.question("› ", { kind: "main" });
    await setup.flush();
    await setup.mockInput.pressKeys(["\x04"]); // Ctrl+D on an empty composer
    assert.equal(await pending, null);
    await app.closed;
    assert.equal(app.ui.isClosed, true);
  } finally {
    await h.close();
  }
});

test("close dumps the transcript to stderr before post-close messages", async () => {
  const h = await makeHarness({ dumpOnClose: true });
  try {
    const { app, setup } = h;
    app.ui.printInfo("first line");
    app.ui.writeText("assistant line");
    app.ui.ensureNewline();
    app.ui.printWarning("last warning");
    setup.mockInput.pressCtrlC(); // empty composer, no onInterrupt -> closes
    await app.closed;
    app.ui.printError("printed after close");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const dumped = h.dumped();
    assert.match(dumped, /first line/);
    assert.match(dumped, /assistant line/);
    assert.match(dumped, /last warning/);
    assert.doesNotMatch(dumped, /\x1b\[/);
    assert.ok(dumped.indexOf("last warning") < dumped.indexOf("printed after close"));
  } finally {
    await h.close();
  }
});

test("a pending question resolves null when closed", async () => {
  const h = await makeHarness();
  try {
    const { app, setup } = h;
    const main = app.reader.question("› ", { kind: "main" });
    await setup.mockInput.typeText("unsent");
    app.reader.close();
    assert.equal(await main, null);
    await app.closed;
    assert.equal(app.ui.isClosed, true);
    const after = await app.reader.question("› ", { kind: "main" });
    assert.equal(after, null);
  } finally {
    await h.close();
  }
});

test("resize refreshes the header and transcript layout", async () => {
  const h = await makeHarness({ width: 100, height: 24 });
  try {
    const { app, setup } = h;
    app.ui.updateChrome({ model: "a-very-long-model-name-that-needs-truncation", account: "someone@example.com", workspaceRoot: "C:\\work\\project" });
    app.ui.printInfo("resize me");
    await h.frame();
    setup.resize(50, 18);
    await setup.flush();
    const frame = setup.captureCharFrame();
    const lines = frame.split("\n").slice(0, -1);
    assert.equal(lines.length, 18);
    assert.ok(lines.every((line) => line.length <= 50));
    assert.match(frame, /a-very-long-model-name/);
    assert.match(frame, /resize me/);
    assert.match(frame, /D:\\projects\\claude-code|C:\\work\\project/);
  } finally {
    await h.close();
  }
});

test("transcript caps visible entries and close dumps the retained scrollback", async () => {
  const h = await makeHarness({ dumpOnClose: true, maxTranscriptEntries: 4 });
  try {
    const { app } = h;
    for (let i = 1; i <= 8; i++) app.ui.printInfo("line " + i);
    const frame = await h.frame();
    assert.doesNotMatch(frame, /line 1\b/);
    assert.match(frame, /line 8/);
    await h.close();
    const dumped = h.dumped();
    assert.match(dumped, /line 1/);
    assert.match(dumped, /line 8/);
  } finally {
    await h.close();
  }
});

test("a replayed history is shown, and PageUp/PageDown scroll through it", async () => {
  const h = await makeHarness({ height: 20 });
  try {
    const { app, setup } = h;
    app.ui.printHistory([
      { kind: "user", text: "the first question" },
      ...Array.from({ length: 30 }, (_, i) => ({ kind: "assistant" as const, text: "reply line " + i })),
    ]);
    const bottom = await h.frame();
    assert.match(bottom, /reply line 29/);
    assert.doesNotMatch(bottom, /the first question/);
    for (let i = 0; i < 10; i++) setup.mockInput.pressKey("\x1b[5~");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.match(await h.frame(), /› the first question/);
    for (let i = 0; i < 10; i++) setup.mockInput.pressKey("\x1b[6~");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.match(await h.frame(), /reply line 29/);
  } finally {
    await h.close();
  }
});

test("streamed Markdown is formatted and edit diffs are shown", async () => {
  const h = await makeHarness();
  try {
    const { app } = h;
    app.ui.writeText("## Head");
    app.ui.writeText("ing\n\nSome **bold** text\n");
    app.ui.ensureNewline();
    app.ui.printToolTrace({ ok: true, text: "edit a.ts +1 −1", diff: ["-old", "+new"] });
    h.setup.mockInput.pressKey("o", { ctrl: true });
    const frame = await h.frame();
    assert.match(frame, /Heading/);
    assert.match(frame, /Some bold text/);
    assert.doesNotMatch(frame, /##|\*\*/);
    assert.match(frame, /-old[\s\S]*\+new/);
  } finally {
    await h.close();
  }
});

test("Tab completes in the composer and Shift+Tab cycles the mode", async () => {
  const h = await makeHarness();
  try {
    const { app, setup } = h;
    let cycled = 0;
    app.reader.completer = (line) => (line === "/mo" ? { line: "/mod", candidates: ["/mode", "/model"] } : null);
    app.reader.onCycleMode = () => cycled++;
    const answer = app.reader.question("> ", { kind: "main" });
    await setup.mockInput.typeText("/mo");
    setup.mockInput.pressTab();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(await h.frame(), /› \/mode[\s\S]*\/model[\s\S]*┃ \/mod/);
    setup.mockInput.pressTab({ shift: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(cycled, 1);
    setup.mockInput.pressEnter();
    assert.equal(await answer, "/mod");
  } finally {
    await h.close();
  }
});

test("an arrow-key list opens, moves, chooses and cancels", async () => {
  const h = await makeHarness();
  try {
    const { app, setup } = h;
    const chosen = app.reader.pick("Model", ["alpha", "beta", "gamma"]);
    let frame = await h.frame();
    assert.match(frame, /› alpha/);
    assert.match(frame, /gamma/);
    setup.mockInput.pressArrow("down");
    assert.match(await h.frame(), /› beta/);
    setup.mockInput.pressEnter();
    assert.equal(await chosen, 1);
    assert.doesNotMatch(await h.frame(), /gamma/);

    const cancelled = app.reader.pick("Model", ["alpha", "beta"]);
    await setup.flush();
    setup.mockInput.pressEscape();
    assert.equal(await cancelled, null);

    // The composer works again afterwards.
    const main = app.reader.question("› ", { kind: "main" });
    await setup.mockInput.typeText("typed");
    setup.mockInput.pressEnter();
    assert.equal(await main, "typed");
  } finally {
    await h.close();
  }
});

test("tool calls and output are collapsed until Ctrl+O", async () => {
  const h = await makeHarness();
  try {
    const { app, setup } = h;
    app.ui.printExec("const secretScript = 1;");
    app.ui.printToolTrace({ ok: true, text: "read a.ts" });
    app.ui.printToolTrace({ ok: true, text: "edit b.ts", diff: ["+added line"] });
    app.ui.printExecResult({ output: "script output", hasOutput: true, isError: false, logs: [], durationMs: 5 });
    let frame = await h.frame();
    assert.ok(frame.includes("▸ exec · 2 calls"), frame);
    for (const hidden of ["secretScript", "read a.ts", "added line", "script output"]) assert.ok(!frame.includes(hidden), hidden);

    setup.mockInput.pressKey("o", { ctrl: true });
    frame = await h.frame();
    for (const part of ["▾ exec", "secretScript", "read a.ts", "added line", "script output"]) assert.ok(frame.includes(part), part);

    setup.mockInput.pressKey("o", { ctrl: true });
    assert.ok(!(await h.frame()).includes("secretScript"));
  } finally {
    await h.close();
  }
});

test("home centers the prompt and a wide session has a responsive sidebar", async () => {
  const h = await makeHarness({ width: 132, height: 34 });
  try {
    const { app, setup } = h;
    app.ui.updateChrome({ model: "Sonnet", account: "work", workspaceRoot: "repo", contextPercent: 38 });
    const home = await h.frame();
    assert.match(home, /Ask anything/);
    assert.match(home, /repo +shift\+tab modes +ctrl\+p commands/);
    assert.match(home, /Edit · Sonnet · Anthropic/);
    const row = home.split("\n").findIndex((line) => line.includes("Ask anything"));
    assert.ok(row >= 14 && row <= 21);
    const answer = app.reader.question(">", { kind: "main" });
    await setup.mockInput.typeText("Review the parser");
    setup.mockInput.pressEnter();
    assert.equal(await answer, "Review the parser");
    const session = await h.frame();
    assert.match(session, /38% used/);
    assert.match(session, /Permissions/);
    const next = app.reader.question(">", { kind: "main" });
    setup.mockInput.pressKey("x", { ctrl: true });
    setup.mockInput.pressKey("b");
    assert.doesNotMatch(await h.frame(), /38% used/);
    setup.mockInput.pressKey("x", { ctrl: true });
    setup.mockInput.pressKey("b");
    assert.match(await h.frame(), /38% used/);
    app.reader.cancelPending();
    assert.equal(await next, null);
    setup.resize(64, 20);
    assert.doesNotMatch(await h.frame(), /38% used/);
    app.showHome();
    const reset = await h.frame();
    assert.match(reset, /Ask anything/);
    assert.doesNotMatch(reset, /Review the parser/);
  } finally {
    await h.close();
  }
});

test("palette search keeps the draft and maps filtered rows to the right command", async () => {
  const h = await makeHarness();
  try {
    const { app, setup } = h;
    const answer = app.reader.question(">", { kind: "main" });
    await setup.mockInput.typeText("draft");
    setup.mockInput.pressKey("p", { ctrl: true });
    assert.match(await h.frame(), /Search commands/);
    await setup.mockInput.typeText("account");
    assert.match(await h.frame(), /› Switch account/);
    assert.doesNotMatch(await h.frame(), /Switch model/);
    setup.mockInput.pressEnter();
    assert.equal(await answer, "/account");
    assert.equal(app.composer.plainText, "draft");
  } finally {
    await h.close();
  }
});

test("arrows choose a file with spaces without submitting the prompt", async () => {
  const h = await makeHarness();
  try {
    const { app, setup } = h;
    app.reader.completer = (line) => line === "read @a" ? { line, candidates: ["a.ts", "another file.ts"] } : null;
    const answer = app.reader.question(">", { kind: "main" });
    await setup.mockInput.typeText("read @a");
    await h.frame();
    setup.mockInput.pressArrow("down");
    assert.match(await h.frame(), /› another file.ts/);
    setup.mockInput.pressEnter();
    await h.frame();
    assert.equal(app.composer.plainText, 'read @"another file.ts" ');
    setup.mockInput.pressEnter();
    assert.equal(await answer, 'read @"another file.ts" ');
  } finally {
    await h.close();
  }
});

const daemonDelay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForCondition(check: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what);
    await daemonDelay(30);
  }
}

test("remote TUI attaches to a daemon session, forwards input and modal answers, replays, and detaches without stopping it", async () => {
  const fake = await startFakeClaude([
    { text: "Remote answer." },
    { text: "```exec\nconst r = await tools.shell.run({ command: \"echo remote\" });\ntext(r.stdout.trim());\n```\n" },
    { text: "Approved remotely." },
  ]);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "daemon-tui-home-"));
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "daemon-tui-work-"));
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC_|CLAUDE|CODEMODE_|RAPTOR_)/i.test(k)));
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    RAPTOR_HOME: home,
    RAPTOR_TEST: "1",
    NODE_ENV: "test",
    RAPTOR_NOTIFY: "off",
    RAPTOR_DAEMON_IDLE_MS: "400",
    CLAUDE_BASE_URL: fake.url,
    CLAUDE_SESSION_KEY: "sk-ant-sid01-test",
  };
  const cliEntry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const h1 = await makeHarness();
  let h2: Harness | null = null;
  try {
    const run1 = runDaemonTui({ version: "test", env, cwd, cliEntry, args: [], openApp: async () => h1.app });
    await waitForCondition(async () => {
      const info = await liveDaemon(env);
      return info !== null && (await daemonListSessions(info)).length === 1;
    }, 15000, "first TUI attach");

    await h1.setup.mockInput.typeText("hello remote");
    h1.setup.mockInput.pressEnter();
    await waitForCondition(async () => /Remote answer\./.test(await h1.frame()), 15000, "streamed reply in remote TUI");
    assert.equal(fake.completions().length, 1);
    await waitForCondition(() => !h1.app.reader.remoteBusy, 15000, "remote TUI idle");

    await h1.setup.mockInput.typeText("run the shell");
    h1.setup.mockInput.pressEnter();
    await waitForCondition(async () => /shell approval/.test(await h1.frame()), 15000, "approval modal in remote TUI");
    assert.equal(h1.app.reader.pendingQuestionKind, "approval");
    await h1.setup.mockInput.typeText("y");
    h1.setup.mockInput.pressEnter();
    await waitForCondition(async () => /Approved remotely\./.test(await h1.frame()), 15000, "reply after approval");
    assert.equal(h1.app.reader.pendingQuestionKind, null);

    // Closing the TUI detaches; the worker and its log stay alive.
    h1.app.close();
    assert.deepEqual(await run1, { kind: "done", code: 0 });
    await h1.close();
    const info = await liveDaemon(env);
    assert.ok(info, "daemon should remain after the TUI closes");
    const sessions = await daemonListSessions(info);
    assert.equal(sessions.length, 1);
    const session = sessions[0]!;
    assert.equal(session.busy, false);
    assert.ok(session.title.length > 0);

    // Reopening attaches to the same session and replays the transcript.
    h2 = await makeHarness();
    const run2 = runDaemonTui({
      version: "test",
      env,
      cwd,
      cliEntry,
      args: [],
      daemonSession: session.id,
      openApp: async () => h2!.app,
    });
    await waitForCondition(async () => {
      const frame = await h2!.frame();
      return /hello remote/.test(frame) && /Remote answer\./.test(frame) && /Approved remotely\./.test(frame);
    }, 15000, "replayed transcript in reopened TUI");
    assert.equal((await daemonListSessions(info)).length, 1);
    h2.app.close();
    assert.deepEqual(await run2, { kind: "done", code: 0 });
    await h2.close();
    h2 = null;

    await daemonStopSession(info, session.id);
    await waitForCondition(async () => (await liveDaemon(env)) === null, 7000, "daemon idle exit after stop");
    assert.equal(fake.completions().length, 3);
  } finally {
    if (h2 !== null) await h2.close().catch(() => {});
    await h1.close().catch(() => {});
    const info = await readDaemonInfo(env).catch(() => null);
    if (info !== null) {
      try {
        process.kill(info.pid);
      } catch {
        /* already gone */
      }
    }
    await fake.close().catch(() => {});
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
});
