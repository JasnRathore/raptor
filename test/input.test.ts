import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { LineReader, stripLineContinuation } from "../src/input.js";

describe("LineReader (non-terminal)", () => {
  it("queues lines that arrive before they are asked for", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = new LineReader({ input, output });
    input.write("first\r\nsecond\nthird");
    input.end();

    assert.equal(await reader.question("> "), "first");
    assert.equal(await reader.question("> "), "second");
    assert.equal(await reader.question("> "), "third");
    assert.equal(await reader.question("> "), null);
    assert.equal(reader.isClosed, true);
  });

  it("resolves a pending question when input arrives later", async () => {
    const input = new PassThrough();
    const reader = new LineReader({ input, output: new PassThrough() });
    const answer = reader.question("> ");
    input.write("late answer\n");
    assert.equal(await answer, "late answer");
  });

  it("resolves pending and later questions with null after EOF", async () => {
    const input = new PassThrough();
    const reader = new LineReader({ input, output: new PassThrough() });
    const pending = reader.question("> ");
    input.end();
    assert.equal(await pending, null);
    assert.equal(await reader.question("> "), null);
  });

  it("writes the prompt only when the output is a TTY", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let written = "";
    output.on("data", (chunk: Buffer) => {
      written += chunk.toString();
    });
    const reader = new LineReader({ input, output });
    input.write("hi\n");
    await reader.question("> ");
    assert.equal(written, "");
  });

  it("cancelPending resolves a waiting question with null without closing", async () => {
    const input = new PassThrough();
    const reader = new LineReader({ input, output: new PassThrough() });
    const pending = reader.question("> ");
    reader.cancelPending();
    assert.equal(await pending, null);
    assert.equal(reader.isClosed, false);
    input.write("next\n");
    assert.equal(await reader.question("> "), "next");
  });
});

describe("stripLineContinuation", () => {
  it("strips one trailing backslash and leaves escaped backslashes alone", () => {
    assert.deepEqual(stripLineContinuation("hello \\"), { text: "hello ", continues: true });
    assert.deepEqual(stripLineContinuation("\\"), { text: "", continues: true });
    assert.deepEqual(stripLineContinuation("hello"), { text: "hello", continues: false });
    assert.deepEqual(stripLineContinuation("C:\\\\"), { text: "C:\\\\", continues: false });
    assert.deepEqual(stripLineContinuation("a\\\\\\"), { text: "a\\\\", continues: true });
  });
});

// ---- terminal backend (fake TTY) -------------------------------------------

type FakeTty = PassThrough & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };

function fakeTty(): { input: FakeTty; output: FakeTty; written: () => string } {
  const input = new PassThrough() as FakeTty;
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new PassThrough() as FakeTty;
  output.isTTY = true;
  let text = "";
  output.on("data", (chunk: Buffer) => {
    text += chunk.toString();
  });
  return { input, output, written: () => text };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function terminalReader(history?: string[]) {
  const tty = fakeTty();
  const reader = new LineReader({ input: tty.input, output: tty.output, ...(history ? { history } : {}) });
  return { ...tty, reader };
}

describe("LineReader (terminal)", () => {
  it("detects a terminal and reads a typed line", async () => {
    const t = terminalReader();
    assert.equal(t.reader.isTerminal, true);
    const answer = t.reader.question("› ");
    await tick();
    t.input.write("hello\r");
    assert.equal(await answer, "hello");
    t.reader.close();
  });

  it("hides masked input on screen and keeps it out of history", async () => {
    const t = terminalReader(["earlier entry"]);
    const answer = t.reader.question("sessionKey › ", { mask: true });
    await tick();
    t.input.write("sk-ant-sid01-supersecret\r");
    assert.equal(await answer, "sk-ant-sid01-supersecret");
    assert.ok(!t.written().includes("supersecret"), `secret leaked into terminal output: ${JSON.stringify(t.written())}`);
    assert.ok(!t.written().includes("sk-ant"), "key prefix is hidden too");
    assert.match(t.written(), /\*{3,}/, "typed characters show as stars");
    assert.deepEqual(t.reader.getHistory(), ["earlier entry"], "masked answers never reach history");
    t.reader.close();
  });

  it("stays masked while editing (backspace refreshes the line)", async () => {
    const t = terminalReader();
    const answer = t.reader.question("sessionKey › ", { mask: true });
    await tick();
    t.input.write("topsecretvalue");
    await sleep(10);
    t.input.write("\x7f\x7f\x7f\x7f\x7f"); // backspace ×5
    await sleep(10);
    t.input.write("VALUE");
    await sleep(10);
    t.input.write("\r");
    assert.equal(await answer, "topsecretVALUE");
    assert.ok(!t.written().includes("topsecret"), "typed text never appears, even after backspace");
    t.reader.close();
  });

  it("joins lines pasted in one burst into a single entry", async () => {
    const t = terminalReader();
    const answer = t.reader.question("› ");
    await tick();
    t.input.write("line one\rline two\rline three\r");
    assert.equal(await answer, "line one\nline two\nline three");
    assert.deepEqual(t.reader.getHistory(), ["line one\nline two\nline three"], "history stores one entry per message");

    const next = t.reader.question("› ");
    await tick();
    t.input.write("plain\r");
    assert.equal(await next, "plain");
    assert.deepEqual(t.reader.getHistory(), ["line one\nline two\nline three", "plain"]);
    t.reader.close();
  });

  it("queues lines typed while no question is waiting", async () => {
    const t = terminalReader();
    t.input.write("first\r");
    await tick();
    t.input.write("second\r");
    await tick();
    assert.equal(await t.reader.question("› "), "first");
    assert.equal(await t.reader.question("› "), "second");
    t.reader.close();
  });

  it("rejects a second question while one is pending", async () => {
    const t = terminalReader();
    const answer = t.reader.question("› ");
    await assert.rejects(t.reader.question("› again "), /another question is pending/);
    await tick();
    t.input.write("ok\r");
    assert.equal(await answer, "ok");
    t.reader.close();
  });

  it("recalls saved and new entries with the Up arrow", async () => {
    const t = terminalReader(["oldest", "saved multi\nline entry"]);
    assert.deepEqual(t.reader.getHistory(), ["oldest", "saved multi\nline entry"]);

    const first = t.reader.question("› ");
    await tick();
    t.input.write("\x1b[A");
    await sleep(20);
    t.input.write("\r");
    assert.equal(await first, "saved multi\nline entry");

    const second = t.reader.question("› ");
    await tick();
    t.input.write("brand new\r");
    assert.equal(await second, "brand new");
    assert.deepEqual(t.reader.getHistory(), ["oldest", "saved multi\nline entry", "brand new"]);
    t.reader.close();
  });

  it("removes one-letter confirmations marked remember:false from history", async () => {
    const t = terminalReader();
    const answer = t.reader.question("Allow? ", { remember: false });
    await tick();
    t.input.write("y\r");
    assert.equal(await answer, "y");
    assert.deepEqual(t.reader.getHistory(), []);
    t.reader.close();
  });

  it("cancelPending resolves the waiting question with null and the next line is not swallowed", async () => {
    const t = terminalReader();
    const answer = t.reader.question("Allow? ");
    await tick();
    t.input.write("half-typed");
    await tick();
    t.reader.cancelPending();
    assert.equal(await answer, null);
    await tick();
    t.input.write("next answer\r");
    assert.equal(await t.reader.question("› "), "next answer");
    t.reader.close();
  });

  it("Esc during a question is ignored by default and cancels with escape:'cancel'", async () => {
    const t = terminalReader();
    let escapes = 0;
    t.reader.onEscape = () => {
      escapes++;
    };

    const ignored = t.reader.question("Allow? ");
    await tick();
    t.input.write("\x1b");
    await sleep(80);
    assert.equal(escapes, 0, "Esc during a prompt never reaches the turn handler");
    t.input.write("y\r");
    assert.equal(await ignored, "y");

    const cancelled = t.reader.question("Pick › ", { escape: "cancel" });
    await tick();
    t.input.write("\x1b");
    assert.equal(await cancelled, null);
    t.reader.close();
  });

  it("Esc with no question pending triggers onEscape (interrupt the turn)", async () => {
    const t = terminalReader();
    let escapes = 0;
    t.reader.onEscape = () => {
      escapes++;
    };
    await tick();
    t.input.write("\x1b");
    await sleep(80);
    assert.equal(escapes, 1);
    t.reader.close();
  });

  it("first Ctrl+C clears a typed line, second Ctrl+C on an empty line interrupts", async () => {
    const t = terminalReader();
    let interrupts = 0;
    t.reader.onInterrupt = () => {
      interrupts++;
    };
    const answer = t.reader.question("› ");
    await tick();
    t.input.write("half typed");
    await tick();
    t.input.write("\x03");
    await tick();
    assert.equal(interrupts, 0, "Ctrl+C with text on the line only clears it");
    t.input.write("fresh\r");
    assert.equal(await answer, "fresh");

    const second = t.reader.question("› ");
    await tick();
    t.input.write("\x03");
    await tick();
    assert.equal(interrupts, 1);
    t.reader.cancelPending();
    assert.equal(await second, null);
    t.reader.close();
  });

  it("resolves a pending question with null when the input ends", async () => {
    const t = terminalReader();
    const pending = t.reader.question("› ");
    await tick();
    t.input.end();
    assert.equal(await pending, null);
    assert.equal(t.reader.isClosed, true);
  });
});
